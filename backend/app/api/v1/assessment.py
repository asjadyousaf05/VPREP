from datetime import datetime, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel

from app.api.v1.tracks import get_track_or_none
from app.core.database import get_db
from app.core.dependencies import get_current_user
from app.services import assessment_service

router = APIRouter()

class TrackIdBody(BaseModel):
    track_id: str
    # Optional target role chosen on the tracks screen before the assessment
    # starts, so the questions personalize to it from the very first one.
    target_role_id: str | None = None
    target_role: str | None = None


class SubmitBody(BaseModel):
    session_id: str
    track_id: str
    answers: dict[str, str]


async def _validate_track_id(track_id: str, db: AsyncIOMotorDatabase) -> None:
    if await get_track_or_none(track_id, db) is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unknown track_id.",
        )


@router.post("/generate-questions")
async def generate_questions(
    payload: TrackIdBody,
    background_tasks: BackgroundTasks,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Start a progressive assessment session for the given track.

    The first question returns immediately. Remaining questions are available
    from deterministic seed prompts and refined in the background by local AI.
    """
    await _validate_track_id(payload.track_id, db)

    session_id, questions = await assessment_service.generate_questions(
        payload.track_id,
        current_user["id"],
        background_tasks,
        target_role_id=payload.target_role_id,
        target_role=payload.target_role,
    )

    return {"session_id": session_id, "questions": questions, "track_id": payload.track_id}


@router.get("/session/{session_id}/question/{question_number}")
async def get_session_question(
    session_id: str,
    question_number: int,
    current_user: dict = Depends(get_current_user),
):
    """Return one assessment question by number without exposing model_answer."""
    return await assessment_service.get_session_question(
        session_id,
        current_user["id"],
        question_number,
    )


@router.post("/submit")
async def submit_assessment(
    payload: SubmitBody,
    response: Response,
    background_tasks: BackgroundTasks,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Queue assessment scoring and plan generation so submit returns quickly."""
    await _validate_track_id(payload.track_id, db)

    session = await db["assessment_sessions"].find_one({"session_id": payload.session_id})
    if session is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Assessment session not found.",
        )

    if session["user_id"] != current_user["id"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This assessment session does not belong to you.",
        )

    if session.get("completed"):
        result, plan = await assessment_service.get_existing_result(current_user["id"], payload.track_id)
        if result is not None:
            if plan is None:
                plan = await assessment_service.generate_plan(
                    current_user["id"],
                    payload.track_id,
                    result["skill_level"],
                )
            return {
                "status": "complete",
                "session_id": payload.session_id,
                "result": result,
                "plan": plan,
            }
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This assessment was already submitted, but the saved result could not be found.",
        )

    scoring_status = session.get("scoring_status")
    if scoring_status == "cancelled":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This assessment was cancelled because the track was unenrolled. Start the track again to take a fresh assessment.",
        )
    if scoring_status in {"pending", "processing"}:
        response.status_code = status.HTTP_202_ACCEPTED
        return {
            "status": scoring_status,
            "session_id": payload.session_id,
            "result": None,
            "plan": None,
            "message": "Your assessment has already been submitted. Scoring is still in progress.",
            "estimated_seconds": 90,
        }

    question_ids = {question["id"] for question in session["questions"]}
    missing_ids = question_ids - set(payload.answers.keys())
    if missing_ids:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Missing answers for question(s): {', '.join(sorted(missing_ids))}",
        )

    now = datetime.now(timezone.utc)
    normalized_answers = {
        question_id: str(payload.answers.get(question_id, "") or "").strip()
        for question_id in question_ids
    }
    too_long = [
        question_id
        for question_id, answer in normalized_answers.items()
        if len(answer) > 900
    ]
    if too_long:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Please keep assessment answers concise (900 characters max each).",
        )

    update_result = await db["assessment_sessions"].update_one(
        {
            "session_id": payload.session_id,
            "user_id": current_user["id"],
            "completed": {"$ne": True},
            "scoring_status": {"$nin": ["pending", "processing"]},
        },
        {
            "$set": {
                "submitted_answers": normalized_answers,
                "submitted_at": now,
                "scoring_status": "pending",
                "scoring_error": None,
            }
        },
    )
    if update_result.modified_count == 0:
        response.status_code = status.HTTP_202_ACCEPTED
        return {
            "status": "processing",
            "session_id": payload.session_id,
            "result": None,
            "plan": None,
            "message": "Your assessment is already being scored.",
            "estimated_seconds": 90,
        }

    background_tasks.add_task(
        assessment_service.process_submitted_assessment,
        payload.session_id,
        current_user["id"],
        payload.track_id,
        normalized_answers,
    )

    response.status_code = status.HTTP_202_ACCEPTED
    return {
        "status": "pending",
        "session_id": payload.session_id,
        "result": None,
        "plan": None,
        "message": "Your assessment was submitted. Scoring will continue in the background.",
        "estimated_seconds": 90,
    }


@router.get("/session/{session_id}/scoring-status")
async def get_session_scoring_status(
    session_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Return async scoring status for a submitted assessment session."""
    session = await db["assessment_sessions"].find_one({"session_id": session_id})
    if session is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Assessment session not found.",
        )
    if session["user_id"] != current_user["id"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This assessment session does not belong to you.",
        )

    result = None
    plan = None
    if session.get("completed"):
        result, plan = await assessment_service.get_existing_result(current_user["id"], session["track_id"])

    return {
        "status": "complete" if session.get("completed") else session.get("scoring_status", "not_submitted"),
        "session_id": session_id,
        "track_id": session["track_id"],
        "result": result,
        "plan": plan,
        "error": session.get("scoring_error"),
        "estimated_seconds": 90,
    }


@router.get("/result/{track_id}")
async def get_result(
    track_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Return the most recent saved assessment result + plan for this track, if any."""
    await _validate_track_id(track_id, db)

    result, plan = await assessment_service.get_existing_result(current_user["id"], track_id)
    scoring_state = await assessment_service.get_latest_assessment_scoring_state(
        current_user["id"],
        track_id,
    )
    if result is not None and scoring_state is not None:
        result_created_at = result.get("created_at")
        submitted_at = scoring_state.get("submitted_at")
        if submitted_at is None or (result_created_at is not None and submitted_at <= result_created_at):
            scoring_state = None
    return {
        "result": result,
        "plan": plan,
        "scoring_status": scoring_state.get("status") if scoring_state else None,
        "session_id": scoring_state.get("session_id") if scoring_state else None,
        "scoring_error": scoring_state.get("error") if scoring_state else None,
    }


@router.get("/plan/{track_id}")
async def get_plan(
    track_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Return the most recent personalized plan for this track, or 404 if none exists."""
    await _validate_track_id(track_id, db)

    plan = await db["plans"].find_one(
        {"user_id": current_user["id"], "track_id": track_id},
        sort=[("created_at", -1)],
    )
    if plan is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No personalized plan found for this track yet.",
        )

    plan["id"] = str(plan.pop("_id"))
    return plan


@router.post("/retake")
async def retake_assessment(
    payload: TrackIdBody,
    background_tasks: BackgroundTasks,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Start a brand-new assessment session without deleting prior history."""
    await _validate_track_id(payload.track_id, db)

    session_id, questions = await assessment_service.generate_questions(
        payload.track_id,
        current_user["id"],
        background_tasks,
        target_role_id=payload.target_role_id,
        target_role=payload.target_role,
    )

    return {"session_id": session_id, "questions": questions, "track_id": payload.track_id}
