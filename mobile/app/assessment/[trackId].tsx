import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import Ionicons from "@expo/vector-icons/Ionicons";
import AnimatedView from "../../components/ui/AnimatedView";
import Toast from "react-native-toast-message";

import Button from "../../components/ui/Button";
import LoadingSpinner from "../../components/ui/LoadingSpinner";
import AssessmentProgress from "../../components/assessment/AssessmentProgress";
import QuestionCard from "../../components/assessment/QuestionCard";
import SkillResultCard from "../../components/assessment/SkillResultCard";
import * as assessmentService from "../../services/assessment.service";
import type { GenerateQuestionsResult } from "../../services/assessment.service";
import * as enrollmentService from "../../services/enrollment.service";
import { useAppStore } from "../../stores/app.store";
import type {
  AssessmentQuestion,
  AssessmentResult,
  PersonalizedPlan,
  QuestionFeedback,
  TrackId,
} from "../../types";
import { colors } from "../../constants/theme";
import { errorHaptic, successHaptic, tapHaptic } from "../../lib/haptics";

// ---------------------------------------------------------------------------
// "checking"          → does a saved result already exist for this track?
// "loading_questions" → backend is preparing the first progressive question
// "answering"         → candidate is typing answers, one question at a time
// "evaluating"        → app is submitting answers to the backend
// "submitted"         → backend accepted answers and scores in the background
// "result"            → score, skill level, and per-question feedback
// ---------------------------------------------------------------------------
type ScreenState =
  | "checking"
  | "loading_questions"
  | "answering"
  | "evaluating"
  | "submitted"
  | "result";

const QUESTION_COUNT = 7;
const MIN_ANSWER_CHARS = 12;
const MAX_ANSWER_CHARS = 700;

const EVALUATING_MESSAGES = [
  "Submitting your assessment...",
  "Saving your answers...",
  "Starting background scoring...",
];

function backendErrorMessage(error: unknown, fallback: string): string {
  const detail = (error as { response?: { data?: { detail?: unknown } } } | undefined)
    ?.response?.data?.detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (Array.isArray(detail)) return detail.map((item) => String(item)).join(", ");
  if ((error as { code?: string } | undefined)?.code === "ECONNABORTED") {
    return "Scoring is taking longer than expected. Keep the app open and try again.";
  }
  return fallback;
}

function scoreBadgeMeta(score: number): { container: string; label: string } {
  if (score >= 8) return { container: "bg-success/15", label: "text-success" };
  if (score >= 5) return { container: "bg-warning/15", label: "text-warning" };
  return { container: "bg-danger/15", label: "text-danger" };
}

interface FeedbackAccordionItemProps {
  feedback: QuestionFeedback;
  index: number;
  expanded: boolean;
  onToggle: () => void;
}

function FeedbackAccordionItem({ feedback, index, expanded, onToggle }: FeedbackAccordionItemProps) {
  const badge = scoreBadgeMeta(feedback.score);

  const handleToggle = () => {
    tapHaptic();
    onToggle();
  };

  return (
    <View className="bg-background-card border border-border rounded-2xl mb-3 overflow-hidden">
      <TouchableOpacity
        onPress={handleToggle}
        activeOpacity={0.8}
        className="flex-row items-center justify-between px-4 py-4"
      >
        <View className="flex-1 pr-3">
          <Text className="text-text-muted text-xs uppercase tracking-wide mb-1">
            Question {index + 1}
          </Text>
          <Text
            className="text-text-primary text-sm font-semibold leading-5"
            numberOfLines={expanded ? undefined : 2}
          >
            {feedback.question}
          </Text>
        </View>
        <View className="items-center">
          <View className={`rounded-full px-3 py-1 mb-1.5 ${badge.container}`}>
            <Text className={`text-xs font-bold ${badge.label}`}>{feedback.score}/10</Text>
          </View>
          <Ionicons
            name={expanded ? "chevron-up" : "chevron-down"}
            size={16}
            color={colors.text.muted}
          />
        </View>
      </TouchableOpacity>

      {/* Mount-on-expand instead of animating height to "auto" (which the web
          AnimatedView ignores and native Moti can't tween) so the accordion
          actually opens and closes on every platform. */}
      {expanded ? (
        <AnimatedView
          from={{ opacity: 0, translateY: -6 }}
          animate={{ opacity: 1, translateY: 0 }}
          transition={{ type: "timing", duration: 200 }}
        >
        <View className="px-4 pb-4">
          <View className="h-px bg-border mb-3" />

          <Text className="text-text-muted text-xs font-semibold uppercase tracking-wide mb-1">
            Your Answer
          </Text>
          <Text className="text-text-secondary text-sm leading-6 mb-3">{feedback.userAnswer}</Text>

          <Text className="text-text-muted text-xs font-semibold uppercase tracking-wide mb-1">
            Feedback
          </Text>
          <Text className="text-text-secondary text-sm leading-6 mb-3">{feedback.feedback}</Text>

          {feedback.scoreRationale ? (
            <View className="mb-3">
              <Text className="text-text-muted text-xs font-semibold uppercase tracking-wide mb-1">
                Score Rationale
              </Text>
              <Text className="text-text-secondary text-sm leading-6">{feedback.scoreRationale}</Text>
            </View>
          ) : null}

          {feedback.criteriaScores && Object.keys(feedback.criteriaScores).length > 0 ? (
            <View className="flex-row flex-wrap gap-2 mb-3">
              {Object.entries(feedback.criteriaScores).map(([criterion, value]) => (
                <View key={criterion} className="rounded-full bg-background-surface px-3 py-1">
                  <Text className="text-text-muted text-xs">
                    {criterion.replace(/_/g, " ")}{" "}
                    <Text className="text-text-secondary font-semibold">{value}/10</Text>
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {feedback.confidence !== null && feedback.confidence !== undefined ? (
            <Text className="text-text-muted text-xs mb-3">
              AI confidence: {Math.round(feedback.confidence * 100)}%
            </Text>
          ) : null}

          <Text className="text-text-muted text-xs font-semibold uppercase tracking-wide mb-1">
            Ideal Answer
          </Text>
          <Text className="text-text-secondary text-sm leading-6">{feedback.modelAnswer}</Text>
        </View>
        </AnimatedView>
      ) : null}
    </View>
  );
}

export default function AssessmentScreen() {
  const { trackId, roleId, role, fresh } = useLocalSearchParams<{
    trackId: TrackId;
    roleId?: string;
    role?: string;
    fresh?: string;
  }>();
  const navigation = useNavigation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const setEnrollments = useAppStore((s) => s.setEnrollments);

  // The target role chosen on the tracks screen before this assessment began.
  // Personalizes the questions and is persisted onto the enrollment afterward.
  const roleSelection = useMemo<assessmentService.AssessmentRoleSelection | undefined>(
    () => (roleId || role ? { targetRoleId: roleId ?? null, targetRole: role ?? null } : undefined),
    [roleId, role]
  );
  const forceFreshAssessment = fresh === "1" || fresh === "true";
  const assessmentRouteKey = useMemo(
    () =>
      [
        trackId,
        roleSelection?.targetRoleId ?? "",
        roleSelection?.targetRole ?? "",
        forceFreshAssessment ? "fresh" : "existing",
      ].join(":"),
    [trackId, roleSelection?.targetRoleId, roleSelection?.targetRole, forceFreshAssessment]
  );

  const [screenState, setScreenState] = useState<ScreenState>("checking");
  const [loadError, setLoadError] = useState<string | null>(null);

  // "answering" state
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [questions, setQuestions] = useState<AssessmentQuestion[]>([]);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [validationError, setValidationError] = useState<string | null>(null);
  const [loadingNextQuestion, setLoadingNextQuestion] = useState(false);

  // "evaluating" state
  const [evalMessageIndex, setEvalMessageIndex] = useState(0);
  const [scoringStatus, setScoringStatus] =
    useState<assessmentService.AssessmentScoringStatus | null>(null);
  const [scoringError, setScoringError] = useState<string | null>(null);
  const [checkingScore, setCheckingScore] = useState(false);

  // "result" state
  const [result, setResult] = useState<AssessmentResult | null>(null);
  const [plan, setPlan] = useState<PersonalizedPlan | null>(null);
  const [expandedFeedbackId, setExpandedFeedbackId] = useState<string | null>(null);

  const invalidateAssessmentCaches = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["assessment"] });
    queryClient.invalidateQueries({ queryKey: ["assessmentResult", trackId] });
    queryClient.invalidateQueries({ queryKey: ["assessment", "track-status"] });
    queryClient.invalidateQueries({ queryKey: ["tracks", "enrolled"] });
    queryClient.invalidateQueries({ queryKey: ["plan", trackId] });
  }, [queryClient, trackId]);

  // -------------------------------------------------------------------------
  // Loading questions (used both for the very first session and for retakes)
  // -------------------------------------------------------------------------
  const beginSession = useCallback(
    async (
      fetcher: (
        id: TrackId,
        role?: assessmentService.AssessmentRoleSelection
      ) => Promise<GenerateQuestionsResult>
    ) => {
      setScreenState("loading_questions");
      setLoadError(null);
      setResult(null);
      setPlan(null);
      setExpandedFeedbackId(null);
      try {
        const session = await fetcher(trackId, roleSelection);
        setSessionId(session.sessionId);
        setQuestions(session.questions);
        setQuestionIndex(0);
        setAnswers({});
        setValidationError(null);
        setLoadingNextQuestion(false);
        setScoringStatus(null);
        setScoringError(null);
        setScreenState("answering");
      } catch (error) {
        console.error("[AssessmentScreen] failed to load questions:", error);
        setLoadingNextQuestion(false);
        try {
          const existing = await assessmentService.getResult(trackId);
          if (
            existing.sessionId &&
            (existing.scoringStatus === "pending" || existing.scoringStatus === "processing")
          ) {
            setSessionId(existing.sessionId);
            setScoringStatus(existing.scoringStatus);
            setScoringError(null);
            setScreenState("submitted");
            invalidateAssessmentCaches();
            return;
          }
        } catch (statusError) {
          console.error("[AssessmentScreen] failed to recover assessment status:", statusError);
        }
        setLoadError(backendErrorMessage(error, "We couldn't prepare your assessment. Please try again."));
      }
    },
    [trackId, roleSelection, invalidateAssessmentCaches]
  );

  // -------------------------------------------------------------------------
  // "checking": look for a saved result first; otherwise start fresh.
  //
  // IMPORTANT EXCEPTION: if `roleSelection` is present it means the user just
  // picked a target role on the tracks screen and wants a brand-new assessment
  // personalized to that role — do NOT show a stale cached result that was
  // generated for a different (or missing) role. Skipping the cache check
  // here is what makes "I selected MLOps Engineer but still see Frontend
  // Developer questions" impossible.
  // -------------------------------------------------------------------------
  const bootstrap = useCallback(async () => {
    setScreenState("checking");
    setLoadError(null);

    try {
      const existing = await assessmentService.getResult(trackId);
      if (
        existing.sessionId &&
        (existing.scoringStatus === "pending" || existing.scoringStatus === "processing")
      ) {
        setSessionId(existing.sessionId);
        setScoringStatus(existing.scoringStatus);
        setScoringError(null);
        setScreenState("submitted");
        return;
      }
      if (!roleSelection && !forceFreshAssessment && existing.result) {
        setResult(existing.result);
        setPlan(existing.plan);
        setExpandedFeedbackId(null);
        setScreenState("result");
        return;
      }
    } catch (error) {
      console.error("[AssessmentScreen] failed to check for an existing result:", error);
    }

    await beginSession(assessmentService.generateQuestions);
  }, [trackId, roleSelection, forceFreshAssessment, beginSession]);

  useEffect(() => {
    bootstrap();
    // Route params are part of the assessment identity. A same-track navigation
    // with `fresh=1` must reset old result UI instead of preserving state from
    // the previous `/assessment/:trackId` instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assessmentRouteKey]);

  // -------------------------------------------------------------------------
  // Rule #4: back navigation is fully blocked while answering or evaluating —
  // hide the header back button + swipe gesture, replace it with a custom
  // "Exit" action that confirms before discarding progress, and intercept the
  // Android hardware back button the same way.
  // -------------------------------------------------------------------------
  // Phase 7 Agent Rule #3: this is a *destructive confirmation* (exiting
  // mid-assessment discards all in-progress answers) — it stays an `Alert`,
  // not a Toast, exactly per the rule's carve-out ("unenroll, exit session,
  // sign out... must stay as Alerts since they require user confirmation").
  const confirmExit = useCallback(() => {
    Alert.alert("Exit assessment?", "Your progress will be lost.", [
      { text: "Cancel", style: "cancel" },
      { text: "Exit", style: "destructive", onPress: () => router.back() },
    ]);
  }, [router]);

  const navigationBlocked = screenState === "answering" || screenState === "evaluating";

  useEffect(() => {
    navigation.setOptions({
      gestureEnabled: !navigationBlocked,
      headerLeft: navigationBlocked ? () => null : undefined,
      headerRight: navigationBlocked
        ? () => (
            <TouchableOpacity
              onPress={() => {
                tapHaptic();
                confirmExit();
              }}
              hitSlop={8}
              className="px-2 py-1"
            >
              <Text className="text-text-secondary text-base font-medium">Exit</Text>
            </TouchableOpacity>
          )
        : undefined,
    });
  }, [navigation, navigationBlocked, confirmExit]);

  useEffect(() => {
    if (!navigationBlocked) return undefined;

    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      confirmExit();
      return true; // swallow the event — never let the OS pop this screen
    });

    return () => subscription.remove();
  }, [navigationBlocked, confirmExit]);

  // -------------------------------------------------------------------------
  // "answering": one question at a time, "Next" gated on a 20-char minimum
  // -------------------------------------------------------------------------
  const currentQuestion = questions[questionIndex] ?? null;
  const currentAnswer = currentQuestion ? answers[currentQuestion.id] ?? "" : "";
  const isLastQuestion = questionIndex === QUESTION_COUNT - 1;
  const meetsMinChars = currentAnswer.trim().length >= MIN_ANSWER_CHARS;

  const handleChangeAnswer = useCallback(
    (text: string) => {
      if (!currentQuestion) return;
      setAnswers((previous) => ({ ...previous, [currentQuestion.id]: text }));
      setValidationError(null);
    },
    [currentQuestion]
  );

  const ensureQuestion = useCallback(
    async (questionNumber: number) => {
      const existing = questions[questionNumber - 1];
      if (existing) return existing;
      if (!sessionId) {
        throw new Error("Assessment session is not ready yet.");
      }

      setLoadingNextQuestion(true);
      try {
        const response = await assessmentService.getSessionQuestion(sessionId, questionNumber);
        setQuestions((previous) => {
          const next = [...previous];
          next[questionNumber - 1] = response.question;
          return next;
        });
        return response.question;
      } finally {
        setLoadingNextQuestion(false);
      }
    },
    [questions, sessionId]
  );

  const finishAssessment = useCallback(
    (nextResult: AssessmentResult, nextPlan: PersonalizedPlan | null, notify = false) => {
      setResult(nextResult);
      setPlan(nextPlan);
      setExpandedFeedbackId(null);
      setScoringStatus("complete");
      setScoringError(null);
      setScreenState("result");
      invalidateAssessmentCaches();
      successHaptic();

      if (notify) {
        Toast.show({
          type: "success",
          text1: "Assessment score ready",
          text2: "Your score, feedback, and plan are ready to review.",
        });
      }

      enrollmentService
        .getEnrollments()
        .then(setEnrollments)
        .catch((enrollmentError) =>
          console.error("[AssessmentScreen] enrollment sync failed:", enrollmentError)
        );
    },
    [setEnrollments, invalidateAssessmentCaches]
  );

  const submitAssessment = useCallback(
    async (finalAnswers: Record<string, string>) => {
      if (!sessionId) return;
      setScreenState("evaluating");
      setScoringError(null);
      try {
        const submission = await assessmentService.submitAssessment(sessionId, trackId, finalAnswers);
        if (submission.status === "complete" && submission.result) {
          finishAssessment(submission.result, submission.plan);
          return;
        }

        setScoringStatus(submission.status);
        setScoringError(null);
        setSessionId(submission.sessionId);
        setScreenState("submitted");
        invalidateAssessmentCaches();
        successHaptic();
        Toast.show({
          type: "success",
          text1: "Assessment submitted",
          text2: "Scoring will finish in the background. We will notify you when it is ready.",
        });
      } catch (error) {
        console.error("[AssessmentScreen] submit failed:", error);
        // Phase 7 Agent Rule #3: this is an *error notification*, not a
        // destructive confirmation (there's nothing to confirm — the answers
        // are still intact and the user just needs to know the scoring
        // attempt failed), so it converts from `Alert.alert` to a `Toast`.
        // The previous `Alert`'s only real job — returning the user to the
        // "answering" state so they can retry — happens immediately rather
        // than waiting on an "OK" tap, since their answers are untouched and
        // there's no risk in resuming right away.
        errorHaptic();
        Toast.show({
          type: "error",
          text1: "Something went wrong",
          text2: backendErrorMessage(error, "We couldn't score your assessment. Please try again."),
        });
        setScreenState("answering");
      }
    },
    [sessionId, trackId, finishAssessment, invalidateAssessmentCaches]
  );

  const handleNext = useCallback(async () => {
    if (!currentQuestion || !meetsMinChars || loadingNextQuestion) return;

    if (!isLastQuestion) {
      try {
        await ensureQuestion(questionIndex + 2);
        setQuestionIndex((index) => index + 1);
      } catch (error) {
        console.error("[AssessmentScreen] failed to load next question:", error);
        errorHaptic();
        Toast.show({
          type: "error",
          text1: "Question unavailable",
          text2: "Check the backend connection and try again.",
        });
      }
      return;
    }

    if (!sessionId) return;

    let resolvedQuestions = [...questions];
    setLoadingNextQuestion(true);
    try {
      for (let number = 1; number <= QUESTION_COUNT; number += 1) {
        if (resolvedQuestions[number - 1]) continue;
        const response = await assessmentService.getSessionQuestion(sessionId, number);
        resolvedQuestions[number - 1] = response.question;
      }
      setQuestions(resolvedQuestions);
    } catch (error) {
      console.error("[AssessmentScreen] failed to verify assessment questions:", error);
      errorHaptic();
      Toast.show({
        type: "error",
        text1: "Assessment not ready",
        text2: "We couldn't load every question for scoring. Please try again.",
      });
      setLoadingNextQuestion(false);
      return;
    }
    setLoadingNextQuestion(false);

    // Final question — re-validate every answer before bundling the submission.
    const tooShort = resolvedQuestions
      .map((question, index) => ({ index, length: (answers[question.id] ?? "").trim().length }))
      .filter((entry) => entry.length < MIN_ANSWER_CHARS);

    if (tooShort.length > 0) {
      setValidationError(
        `Please add a bit more detail to question ${tooShort
          .map((entry) => entry.index + 1)
          .join(", ")} (at least ${MIN_ANSWER_CHARS} characters each) before submitting.`
      );
      return;
    }

    const finalAnswers = Object.fromEntries(
      resolvedQuestions.map((question) => [question.id, (answers[question.id] ?? "").trim()])
    );

    submitAssessment(finalAnswers);
  }, [
    currentQuestion,
    meetsMinChars,
    loadingNextQuestion,
    isLastQuestion,
    sessionId,
    questions,
    answers,
    submitAssessment,
    ensureQuestion,
    questionIndex,
  ]);

  // -------------------------------------------------------------------------
  // "evaluating": cycle the status copy every 2.5s while local AI scores + plans
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (screenState !== "evaluating") return undefined;

    setEvalMessageIndex(0);
    const intervalId = setInterval(() => {
      setEvalMessageIndex((index) => (index + 1) % EVALUATING_MESSAGES.length);
    }, 2500);

    return () => clearInterval(intervalId);
  }, [screenState]);

  const refreshScoringStatus = useCallback(
    async (showToast = false) => {
      if (!sessionId) return;
      setCheckingScore(true);
      try {
        const status = await assessmentService.getAssessmentScoringStatus(sessionId);
        setScoringStatus(status.status);
        setScoringError(status.error);
        invalidateAssessmentCaches();

        if (status.status === "complete" && status.result) {
          finishAssessment(status.result, status.plan, true);
          return;
        }

        if (status.status === "failed") {
          errorHaptic();
          if (showToast) {
            Toast.show({
              type: "error",
              text1: "Scoring needs another try",
              text2: status.error ?? "Please retake or submit the assessment again.",
            });
          }
          return;
        }

        if (status.status === "cancelled") {
          setScoringError("This assessment was cancelled because the track was unenrolled.");
          if (showToast) {
            Toast.show({
              type: "info",
              text1: "Assessment cancelled",
              text2: "Start the track again to take a fresh assessment.",
            });
          }
          return;
        }

        if (showToast) {
          Toast.show({
            type: "info",
            text1: "Scoring in progress",
            text2: "Your result is not ready yet. You can keep using the app.",
          });
        }
      } catch (error) {
        console.error("[AssessmentScreen] scoring status check failed:", error);
        if (showToast) {
          Toast.show({
            type: "error",
            text1: "Couldn't check status",
            text2: "Please check your connection and try again.",
          });
        }
      } finally {
        setCheckingScore(false);
      }
    },
    [sessionId, finishAssessment, invalidateAssessmentCaches]
  );

  useEffect(() => {
    if (screenState !== "submitted" || !sessionId) return undefined;

    refreshScoringStatus(false);
    const intervalId = setInterval(() => {
      refreshScoringStatus(false);
    }, 7000);

    return () => clearInterval(intervalId);
  }, [screenState, sessionId, refreshScoringStatus]);

  // -------------------------------------------------------------------------
  // "result": retake restarts the whole flow from "loading_questions"
  // -------------------------------------------------------------------------
  const handleRetake = useCallback(() => {
    beginSession(assessmentService.retake);
  }, [beginSession]);

  const handleViewPlan = useCallback(() => {
    router.push(`/plan/${trackId}`);
  }, [router, trackId]);

  const handleGoHome = useCallback(() => {
    invalidateAssessmentCaches();
    router.replace("/(app)");
  }, [router, invalidateAssessmentCaches]);

  const toggleFeedback = useCallback((questionId: string) => {
    setExpandedFeedbackId((current) => (current === questionId ? null : questionId));
  }, []);

  // =========================================================================
  // Render
  // =========================================================================

  if (screenState === "checking") {
    return <LoadingSpinner fullScreen size="large" />;
  }

  if (screenState === "loading_questions") {
    return (
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-1 items-center justify-center px-10">
          <LoadingSpinner size="large" />
          <Text className="text-text-primary text-base font-semibold mt-5 text-center">
            {loadError ?? "Preparing your assessment..."}
          </Text>
          {!loadError ? (
            <Text className="text-text-muted text-sm text-center mt-2">
              Your first question loads immediately while local AI refines the rest in the background.
            </Text>
          ) : (
            <Button
              label="Try Again"
              size="md"
              variant="secondary"
              onPress={() => beginSession(assessmentService.generateQuestions)}
            />
          )}
        </View>
      </SafeAreaView>
    );
  }

  if (screenState === "answering") {
    return (
      <SafeAreaView className="flex-1 bg-background" edges={["bottom", "left", "right"]}>
        {/* Phase 7 polish: this is the app's primary free-text input screen —
            wrap it in KeyboardAvoidingView (so the "Next/Submit" button never
            sits underneath the keyboard on iOS) and a tap-to-dismiss layer
            (so tapping anywhere outside the multiline TextInput closes the
            keyboard, matching standard form UX). */}
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          className="flex-1"
        >
          <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
            <View className="flex-1">
              <ScrollView
                className="flex-1 px-5"
                contentContainerStyle={{ paddingTop: 16, paddingBottom: 24 }}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
              >
                <AssessmentProgress current={questionIndex + 1} total={QUESTION_COUNT} />

                <View className="mt-5">
                  {currentQuestion ? (
                    <QuestionCard
                      question={currentQuestion}
                      value={currentAnswer}
                      onChangeText={handleChangeAnswer}
                      minChars={MIN_ANSWER_CHARS}
                      maxChars={MAX_ANSWER_CHARS}
                    />
                  ) : (
                    <View className="bg-background-card border border-border rounded-2xl p-8 items-center">
                      <LoadingSpinner size="large" />
                      <Text className="text-text-primary text-sm font-semibold mt-4">
                        Loading your next question...
                      </Text>
                    </View>
                  )}
                </View>

                {validationError ? (
                  <View className="bg-danger/10 border border-danger rounded-xl px-4 py-3 mt-4">
                    <Text className="text-danger text-sm">{validationError}</Text>
                  </View>
                ) : null}
              </ScrollView>

              <View className="px-5 pb-4 pt-2 border-t border-border bg-background">
                <Button
                  label={
                    loadingNextQuestion
                      ? "Loading Question"
                      : isLastQuestion
                        ? "Score Assessment"
                        : "Save & Continue"
                  }
                  onPress={handleNext}
                  disabled={!meetsMinChars || loadingNextQuestion}
                  loading={loadingNextQuestion}
                  fullWidth
                />
              </View>
            </View>
          </TouchableWithoutFeedback>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  if (screenState === "evaluating") {
    return (
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-1 items-center justify-center px-10">
          <AnimatedView
            from={{ scale: 0.9, opacity: 0.6 }}
            animate={{ scale: 1.05, opacity: 1 }}
            transition={{ type: "timing", duration: 900, loop: true }}
          >
            <LoadingSpinner size="large" />
          </AnimatedView>

          <AnimatedView
            key={evalMessageIndex}
            from={{ opacity: 0, translateY: 8 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: "timing", duration: 280 }}
            className="mt-6"
          >
            <Text className="text-text-primary text-base font-semibold text-center">
              {EVALUATING_MESSAGES[evalMessageIndex]}
            </Text>
          </AnimatedView>

          <Text className="text-text-muted text-sm text-center mt-2">
            Your answers are being handed off securely. Scoring will continue in the background.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  if (screenState === "submitted") {
    const failed = scoringStatus === "failed" || scoringStatus === "cancelled";
    const cancelled = scoringStatus === "cancelled";
    return (
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-1 px-6 justify-center">
          <AnimatedView
            from={{ opacity: 0, translateY: 10 }}
            animate={{ opacity: 1, translateY: 0 }}
            transition={{ type: "timing", duration: 260 }}
            className="bg-background-card border border-border rounded-2xl px-5 py-6"
          >
            <View className="items-center">
              <View
                className={`w-14 h-14 rounded-full items-center justify-center mb-4 ${
                  failed ? "bg-danger/15" : "bg-success/15"
                }`}
              >
                <Ionicons
                  name={failed ? "alert-circle-outline" : "checkmark-circle-outline"}
                  size={30}
                  color={failed ? colors.danger : colors.success}
                />
              </View>

              <Text className="text-text-primary text-xl font-bold text-center">
                {cancelled
                  ? "Assessment cancelled"
                  : failed
                    ? "Scoring did not complete"
                    : "Assessment submitted"}
              </Text>
              <Text className="text-text-muted text-sm leading-6 text-center mt-2">
                {cancelled
                  ? "This track was unenrolled, so the pending assessment was cancelled. Start the track again to take a fresh assessment."
                  : failed
                    ? scoringError ?? "We could not finish scoring this assessment. Please retake it when you are ready."
                    : "Your answers are saved. AI scoring and plan generation are running in the background, so you can keep using V-Prep."}
              </Text>

              {!failed ? (
                <View className="rounded-full bg-background-surface px-3 py-1.5 mt-4">
                  <Text className="text-text-secondary text-xs font-semibold">
                    Status: {scoringStatus === "processing" ? "Scoring in progress" : "Queued for scoring"}
                  </Text>
                </View>
              ) : null}
            </View>

            <View className="mt-6 gap-3">
              {!failed ? (
                <Button
                  label={checkingScore ? "Checking" : "Check Now"}
                  onPress={() => refreshScoringStatus(true)}
                  loading={checkingScore}
                  disabled={checkingScore}
                  fullWidth
                />
              ) : cancelled ? (
                <Button label="Back to Tracks" onPress={() => router.replace("/(app)/tracks")} fullWidth />
              ) : (
                <Button label="Retake Assessment" onPress={handleRetake} fullWidth />
              )}
              <Button label="Continue to App" variant="secondary" onPress={handleGoHome} fullWidth />
            </View>
          </AnimatedView>
        </View>
      </SafeAreaView>
    );
  }

  // screenState === "result"
  return (
    <SafeAreaView className="flex-1 bg-background" edges={["bottom", "left", "right"]}>
      <ScrollView
        className="flex-1 px-5"
        contentContainerStyle={{ paddingTop: 20, paddingBottom: 32 }}
        showsVerticalScrollIndicator={false}
      >
        {result ? (
          <SkillResultCard skillLevel={result.skillLevel} score={result.score} breakdown={result.breakdown} />
        ) : null}

        {result && result.perQuestionFeedback.length > 0 ? (
          <View className="mt-8">
            <Text className="text-text-primary text-lg font-semibold mb-3">Question Breakdown</Text>
            <Text className="text-text-muted text-xs mb-4">
              Tap a question to see your answer, local AI feedback, and the ideal answer.
            </Text>
            {result.perQuestionFeedback.map((feedback, index) => (
              <FeedbackAccordionItem
                key={feedback.questionId}
                feedback={feedback}
                index={index}
                expanded={expandedFeedbackId === feedback.questionId}
                onToggle={() => toggleFeedback(feedback.questionId)}
              />
            ))}
          </View>
        ) : null}

        <View className="mt-4 gap-3">
          <Button label="View My Plan" onPress={handleViewPlan} fullWidth disabled={!plan} />
          <Button label="Retake Assessment" variant="ghost" onPress={handleRetake} fullWidth />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
