import asyncio
import logging
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from bson import ObjectId
from bson.errors import InvalidId
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel, EmailStr, Field
from pymongo import ReturnDocument

from app.core.config import get_settings
from app.core.database import get_db
from app.core.dependencies import get_current_user, require_role
from app.core.security import (
    create_demo_token,
    create_local_auth_token,
    generate_verification_code,
    hash_password,
    hash_verification_code,
    verify_firebase_token,
    verify_password,
    verify_verification_code,
)
from app.models.user import RoleUpdate, UserResponse
from app.services.email_service import send_verification_code

router = APIRouter()
logger = logging.getLogger("vprep.auth")
sync_bearer_scheme = HTTPBearer(auto_error=False)
EMAIL_VERIFICATION_PURPOSE = "register"
EMAIL_VERIFICATION_TTL_MINUTES = 10
EMAIL_VERIFICATION_MAX_ATTEMPTS = 5

# ---------------------------------------------------------------------------
# Demo account registry — these users are created on-demand in MongoDB the
# first time `/auth/demo-login` is called for each key, then reused.
# Matches the names in `scripts/seed_demo_data.py` so that seeded candidates
# have a matching demo-login entry.
# ---------------------------------------------------------------------------
_DEMO_ACCOUNTS: dict[str, dict[str, Any]] = {
    "superadmin": {
        "email": "superadmin@demo.vprep",
        "display_name": "Demo Superadmin",
        "role": "superadmin",
        "photo_url": None,
    },
    "admin": {
        "email": "admin@demo.vprep",
        "display_name": "Demo Admin",
        "role": "admin",
        "photo_url": None,
    },
    "candidate1": {
        "email": "ahmad.raza@demo.vprep",
        "display_name": "Ahmad Raza",
        "role": "candidate",
        "photo_url": None,
        "profile_complete": True,
        "normalized_level": "intermediate",
        "target_role": "ML/AI Engineer",
        "preferred_track_id": "ml_ai",
    },
    "candidate2": {
        "email": "fatima.malik@demo.vprep",
        "display_name": "Fatima Malik",
        "role": "candidate",
        "photo_url": None,
        "profile_complete": True,
        "normalized_level": "beginner",
        "target_role": "Frontend Developer",
        "preferred_track_id": "web_dev",
    },
    "candidate3": {
        "email": "usman.khan@demo.vprep",
        "display_name": "Usman Khan",
        "role": "candidate",
        "photo_url": None,
        "profile_complete": True,
        "normalized_level": "advanced",
        "target_role": "DevOps Engineer",
        "preferred_track_id": "devops",
    },
}


class DemoLoginRequest(BaseModel):
    account_key: str


class DemoLoginResponse(BaseModel):
    token: str
    user: UserResponse


class EmailPasswordRegisterRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    display_name: str = Field(min_length=2, max_length=80)


class EmailPasswordLoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


class VerifyEmailRequest(BaseModel):
    email: EmailStr
    code: str = Field(min_length=6, max_length=6)


class ResendEmailVerificationRequest(BaseModel):
    email: EmailStr


class VerificationStartResponse(BaseModel):
    message: str
    email: EmailStr
    verification_required: bool = True
    dev_verification_code: str | None = None


class EmailAuthResponse(BaseModel):
    token: str
    user: UserResponse


def _serialize_user(user: dict) -> dict:
    """Convert a Mongo user document into an API-shaped dict (_id -> id)."""
    serialized = dict(user)
    serialized["id"] = str(serialized.pop("_id"))
    return serialized


def _auth_detail(reason: str) -> str:
    settings = get_settings()
    return reason if settings.is_development else "Invalid authentication token."


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _normalize_email(email: str) -> str:
    return email.strip().lower()


def _normalize_display_name(display_name: str) -> str:
    return re.sub(r"\s+", " ", display_name).strip()


def _local_firebase_uid() -> str:
    return f"local_{secrets.token_urlsafe(24)}"


def _verified_firebase_email(decoded_token: dict) -> str:
    email = _normalize_email(str(decoded_token.get("email") or ""))
    if not email:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Firebase account does not include an email address.",
        )
    if decoded_token.get("email_verified") is not True:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Please verify your Google email before signing in.",
        )
    return email


def _ensure_password_strength(password: str) -> None:
    if len(password) < 8:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Password must be at least 8 characters.",
        )
    if len(password.encode("utf-8")) > 72:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Password is too long. Please use 72 bytes or fewer.",
        )
    if not re.search(r"[A-Za-z]", password) or not re.search(r"\d", password):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Password must include at least one letter and one number.",
        )


def _as_aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _dev_code_if_allowed(code: str, delivered: bool) -> str | None:
    settings = get_settings()
    if settings.is_development and not delivered:
        return code
    return None


async def _issue_verification_code(
    db: AsyncIOMotorDatabase,
    email: str,
    display_name: str | None,
) -> str | None:
    code = generate_verification_code()
    now = _now()

    await db["email_verification_codes"].delete_many(
        {"email": email, "purpose": EMAIL_VERIFICATION_PURPOSE}
    )
    await db["email_verification_codes"].insert_one(
        {
            "email": email,
            "purpose": EMAIL_VERIFICATION_PURPOSE,
            "code_hash": hash_verification_code(email, code),
            "attempts": 0,
            "created_at": now,
            "expires_at": now + timedelta(minutes=EMAIL_VERIFICATION_TTL_MINUTES),
        }
    )

    try:
        delivered = await asyncio.to_thread(send_verification_code, email, code, display_name)
    except Exception as exc:
        logger.exception("Failed to send verification email to %s", email)
        settings = get_settings()
        if settings.resend_configured or not settings.is_development:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Could not send verification email. Please try again later.",
            ) from exc
        delivered = False

    if not delivered and not get_settings().is_development:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Email verification is not configured.",
        )

    return _dev_code_if_allowed(code, delivered)


async def _find_password_user(email: str, db: AsyncIOMotorDatabase) -> dict | None:
    return await db["users"].find_one({"email": email, "password_hash": {"$exists": True}})


def _email_auth_response(user: dict) -> EmailAuthResponse:
    serialized = _serialize_user(user)
    return EmailAuthResponse(
        token=create_local_auth_token(serialized["id"]),
        user=UserResponse(**serialized),
    )


def _log_sync_authorization_header(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None,
) -> None:
    settings = get_settings()
    if not settings.is_development:
        return

    authorization = request.headers.get("authorization")
    logger.info(
        "[AuthDebug] /auth/sync Authorization header: %s",
        {
            "has_authorization_header": bool(authorization),
            "starts_with_bearer": authorization.lower().startswith("bearer ")
            if authorization
            else False,
            "token_length": len(credentials.credentials) if credentials else 0,
        },
    )


@router.post("/sync", response_model=UserResponse)
async def sync_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(sync_bearer_scheme),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Verify the caller's Firebase token and upsert their user document.

    New users are created with role="candidate"; existing users have their
    profile fields refreshed from the latest Firebase claims.
    """
    _log_sync_authorization_header(request, credentials)
    if credentials is None:
        authorization = request.headers.get("authorization")
        reason = "malformed_bearer_token" if authorization else "missing_authorization_header"
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=_auth_detail(reason),
        )

    decoded_token = verify_firebase_token(credentials.credentials)

    firebase_uid = decoded_token["uid"]
    email = _verified_firebase_email(decoded_token)
    display_name = decoded_token.get("name") or email.split("@")[0]
    photo_url = decoded_token.get("picture")

    now = datetime.now(timezone.utc)

    user = await db["users"].find_one({"firebase_uid": firebase_uid})
    if user is not None:
        user = await db["users"].find_one_and_update(
            {"_id": user["_id"]},
            {
                "$set": {
                    "email": email,
                    "display_name": display_name,
                    "photo_url": photo_url,
                    "updated_at": now,
                },
                "$addToSet": {"auth_providers": "firebase"},
            },
            return_document=ReturnDocument.AFTER,
        )
    else:
        existing_by_email = await db["users"].find_one({"email": email})
        if existing_by_email is not None:
            user = await db["users"].find_one_and_update(
                {"_id": existing_by_email["_id"]},
                {
                    "$set": {
                        "firebase_uid": firebase_uid,
                        "email": email,
                        "display_name": display_name,
                        "photo_url": photo_url,
                        "updated_at": now,
                    },
                    "$addToSet": {"auth_providers": "firebase"},
                },
                return_document=ReturnDocument.AFTER,
            )
        else:
            user = await db["users"].find_one_and_update(
                {"firebase_uid": firebase_uid},
                {
                    "$setOnInsert": {
                        "firebase_uid": firebase_uid,
                        "role": "candidate",
                        "profile_complete": False,
                        "created_at": now,
                    },
                    "$set": {
                        "email": email,
                        "display_name": display_name,
                        "photo_url": photo_url,
                        "updated_at": now,
                    },
                    "$addToSet": {"auth_providers": "firebase"},
                },
                upsert=True,
                return_document=ReturnDocument.AFTER,
            )

    return _serialize_user(user)


@router.post(
    "/register",
    response_model=VerificationStartResponse,
    status_code=status.HTTP_201_CREATED,
)
async def register_with_email_password(
    payload: EmailPasswordRegisterRequest,
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Create or attach a password account, then send a verification code."""
    email = _normalize_email(str(payload.email))
    display_name = _normalize_display_name(payload.display_name)
    _ensure_password_strength(payload.password)

    now = _now()
    existing = await db["users"].find_one({"email": email})
    if (
        existing
        and existing.get("password_hash")
        and existing.get("email_password_verified") is True
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account already exists for this email. Please sign in instead.",
        )

    password_hash = hash_password(payload.password)

    if existing:
        await db["users"].update_one(
            {"_id": existing["_id"]},
            {
                "$set": {
                    "display_name": display_name,
                    "password_hash": password_hash,
                    "email_password_verified": False,
                    "updated_at": now,
                },
                "$addToSet": {"auth_providers": "password"},
            },
        )
    else:
        await db["users"].insert_one(
            {
                "firebase_uid": _local_firebase_uid(),
                "email": email,
                "display_name": display_name,
                "photo_url": None,
                "role": "candidate",
                "profile_complete": False,
                "password_hash": password_hash,
                "email_password_verified": False,
                "auth_providers": ["password"],
                "created_at": now,
                "updated_at": now,
            }
        )

    dev_code = await _issue_verification_code(db, email, display_name)
    return VerificationStartResponse(
        message="Verification code sent. Please check your email.",
        email=email,
        dev_verification_code=dev_code,
    )


@router.post("/verify-email", response_model=EmailAuthResponse)
async def verify_email_code(
    payload: VerifyEmailRequest,
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Verify a registration code and return a logged-in password session."""
    email = _normalize_email(str(payload.email))
    code = payload.code.strip()
    now = _now()

    record = await db["email_verification_codes"].find_one(
        {"email": email, "purpose": EMAIL_VERIFICATION_PURPOSE},
        sort=[("created_at", -1)],
    )
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No active verification code was found. Please request a new code.",
        )

    expires_at = _as_aware_utc(record["expires_at"])
    if expires_at <= now:
        await db["email_verification_codes"].delete_one({"_id": record["_id"]})
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Verification code expired. Please request a new code.",
        )

    attempts = int(record.get("attempts", 0))
    if attempts >= EMAIL_VERIFICATION_MAX_ATTEMPTS:
        await db["email_verification_codes"].delete_one({"_id": record["_id"]})
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many incorrect attempts. Please request a new code.",
        )

    if not verify_verification_code(email, code, record["code_hash"]):
        await db["email_verification_codes"].update_one(
            {"_id": record["_id"]},
            {"$inc": {"attempts": 1}},
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid verification code.",
        )

    user = await db["users"].find_one_and_update(
        {"email": email, "password_hash": {"$exists": True}},
        {
            "$set": {
                "email_password_verified": True,
                "email_verified_at": now,
                "updated_at": now,
            },
            "$addToSet": {"auth_providers": "password"},
        },
        return_document=ReturnDocument.AFTER,
    )
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Password account not found. Please register again.",
        )

    await db["email_verification_codes"].delete_one({"_id": record["_id"]})
    return _email_auth_response(user)


@router.post("/login", response_model=EmailAuthResponse)
async def login_with_email_password(
    payload: EmailPasswordLoginRequest,
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Sign in with a verified email/password account."""
    email = _normalize_email(str(payload.email))
    user = await _find_password_user(email, db)
    if user is None or not verify_password(payload.password, user.get("password_hash")):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password.",
        )

    if user.get("email_password_verified") is not True:
        dev_code = await _issue_verification_code(db, email, user.get("display_name"))
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "message": "Please verify your email before signing in. We sent a new code.",
                "email": email,
                "dev_verification_code": dev_code,
            },
        )

    await db["users"].update_one({"_id": user["_id"]}, {"$set": {"last_login_at": _now()}})
    return _email_auth_response(user)


@router.post("/resend-verification", response_model=VerificationStartResponse)
async def resend_email_verification(
    payload: ResendEmailVerificationRequest,
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Send a fresh verification code for an unverified password account."""
    email = _normalize_email(str(payload.email))
    user = await _find_password_user(email, db)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No password account was found for this email.",
        )

    if user.get("email_password_verified") is True:
        return VerificationStartResponse(
            message="This email is already verified. Please sign in.",
            email=email,
            verification_required=False,
        )

    dev_code = await _issue_verification_code(db, email, user.get("display_name"))
    return VerificationStartResponse(
        message="Verification code sent. Please check your email.",
        email=email,
        dev_verification_code=dev_code,
    )


@router.get("/me", response_model=UserResponse)
async def get_me(current_user: dict = Depends(get_current_user)):
    """Return the currently authenticated user."""
    return current_user


@router.post("/promote", response_model=UserResponse)
async def promote_user(
    payload: RoleUpdate,
    current_user: dict = Depends(require_role("superadmin")),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Change another user's role. Superadmin-only; cannot target yourself."""
    if payload.target_user_id == current_user["id"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="You cannot change your own role.",
        )

    try:
        target_object_id = ObjectId(payload.target_user_id)
    except InvalidId:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Target user not found.",
        )

    now = datetime.now(timezone.utc)

    user = await db["users"].find_one_and_update(
        {"_id": target_object_id},
        {"$set": {"role": payload.role.value, "updated_at": now}},
        return_document=ReturnDocument.AFTER,
    )

    if user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Target user not found.",
        )

    return _serialize_user(user)


# ---------------------------------------------------------------------------
# Demo login — no Firebase, no Google, testing only
# ---------------------------------------------------------------------------

@router.post("/demo-login", response_model=DemoLoginResponse)
async def demo_login(
    payload: DemoLoginRequest,
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Create or retrieve a demo user and return a locally-signed JWT.

    Idempotent: calling this twice for the same `account_key` returns the same
    MongoDB document (looked up by email) with a fresh token.  The endpoint is
    intentionally unauthenticated — it exists solely to make switching between
    test personas quick during development; it should be removed or disabled
    before a production deployment.
    """
    account = _DEMO_ACCOUNTS.get(payload.account_key)
    if account is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unknown demo account key '{payload.account_key}'. "
                   f"Valid keys: {', '.join(_DEMO_ACCOUNTS)}",
        )

    now = datetime.now(timezone.utc)
    firebase_uid = f"demo_{payload.account_key}"

    # Upsert — so the endpoint works even before seed_demo_data.py has been run.
    user = await db["users"].find_one_and_update(
        {"email": account["email"]},
        {
            "$setOnInsert": {
                "firebase_uid": firebase_uid,
                "role": account["role"],
                "created_at": now,
            },
            "$set": {
                "email": account["email"],
                "display_name": account["display_name"],
                "photo_url": account["photo_url"],
                "profile_complete": account.get("profile_complete", account["role"] != "candidate"),
                "normalized_level": account.get("normalized_level"),
                "target_role": account.get("target_role"),
                "preferred_track_id": account.get("preferred_track_id"),
                "updated_at": now,
            },
        },
        upsert=True,
        return_document=ReturnDocument.AFTER,
    )

    user_id = str(user["_id"])
    token = create_demo_token(user_id)
    serialized = _serialize_user(user)

    return DemoLoginResponse(token=token, user=UserResponse(**serialized))
