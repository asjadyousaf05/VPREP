import { useEffect, useRef } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import { GoogleAuthProvider, signInWithCredential } from "firebase/auth";

import LoadingSpinner from "../components/ui/LoadingSpinner";
import { useAuthStore } from "../stores/auth.store";
import { useAppStore } from "../stores/app.store";
import api from "../services/api";
import { syncUser } from "../services/auth.service";
import { getEnrollments } from "../services/enrollment.service";
import { firebaseAuth } from "../lib/firebase";
import {
  MOBILE_ROLE_BLOCK_MESSAGE,
  ensureMobileCandidate,
  isCandidateUser,
  isMobileRoleAccessError,
} from "../lib/mobileAuthAccess";

WebBrowser.maybeCompleteAuthSession();

function paramValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function urlParamValue(url: string | null, key: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    const queryValue = parsed.searchParams.get(key);
    if (queryValue) return queryValue;

    const fragment = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
    const fragmentValue = new URLSearchParams(fragment).get(key);
    return fragmentValue ?? undefined;
  } catch {
    return undefined;
  }
}

export default function OAuthRedirectScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const callbackUrl = Linking.useURL();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const isOAuthProcessing = useAuthStore((s) => s.isOAuthProcessing);
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const setToken = useAuthStore((s) => s.setToken);
  const setOAuthProcessing = useAuthStore((s) => s.setOAuthProcessing);
  const setAccessMessage = useAuthStore((s) => s.setAccessMessage);
  const setEnrollments = useAppStore((s) => s.setEnrollments);
  const handledRef = useRef(false);

  useEffect(() => {
    if (!__DEV__) return;
    const keys = Object.keys(params);
    console.log("[OAuthRedirect] callback route reached", {
      paramKeys: keys,
      hasIdToken: keys.includes("id_token"),
      hasAccessToken: keys.includes("access_token"),
      hasCode: keys.includes("code"),
      hasError: keys.includes("error"),
    });
  }, [params]);

  useEffect(() => {
    if (handledRef.current) return;

    const idToken = paramValue(params.id_token) ?? urlParamValue(callbackUrl, "id_token");
    const accessToken = paramValue(params.access_token) ?? urlParamValue(callbackUrl, "access_token");
    const error = paramValue(params.error) ?? urlParamValue(callbackUrl, "error");
    const errorDescription =
      paramValue(params.error_description) ?? urlParamValue(callbackUrl, "error_description");

    if (error) {
      handledRef.current = true;
      setOAuthProcessing(false);
      setAccessMessage(errorDescription || "Google sign-in was cancelled or failed.");
      router.replace("/(auth)/login");
      return;
    }

    if (!idToken && !accessToken) return;

    handledRef.current = true;
    setOAuthProcessing(true);
    setAccessMessage(null);

    (async () => {
      try {
        const credential = GoogleAuthProvider.credential(idToken ?? null, accessToken ?? null);
        const userCredential = await signInWithCredential(firebaseAuth, credential);
        const firebaseIdToken = await userCredential.user.getIdToken(true);
        const backendUser = ensureMobileCandidate(await syncUser(firebaseIdToken));

        await setToken(firebaseIdToken);
        api.defaults.headers.common.Authorization = `Bearer ${firebaseIdToken}`;
        setUser(backendUser);

        try {
          setEnrollments(await getEnrollments());
        } catch (enrollmentError) {
          if (__DEV__) {
            console.warn("[OAuthRedirect] failed to load enrollments:", enrollmentError);
          }
        }

        router.replace(backendUser.profileComplete === false ? "/onboarding" : "/(app)");
      } catch (authError) {
        await setToken(null);
        setUser(null);
        setEnrollments([]);
        setAccessMessage(
          isMobileRoleAccessError(authError)
            ? MOBILE_ROLE_BLOCK_MESSAGE
            : "Google sign-in could not be completed. Please try again."
        );
        if (__DEV__) {
          console.warn("[OAuthRedirect] Google callback failed:", authError);
        }
        router.replace("/(auth)/login");
      } finally {
        setOAuthProcessing(false);
      }
    })();
  }, [
    params,
    callbackUrl,
    router,
    setAccessMessage,
    setEnrollments,
    setOAuthProcessing,
    setToken,
    setUser,
  ]);

  useEffect(() => {
    if (isAuthenticated) {
      if (isCandidateUser(user)) {
        router.replace(user.profileComplete === false ? "/onboarding" : "/(app)");
      } else {
        router.replace("/(auth)/login");
      }
      return;
    }

    if (isOAuthProcessing) return;

    const fallback = setTimeout(() => {
      const state = useAuthStore.getState();
      if (!state.isAuthenticated && !state.isOAuthProcessing) {
        router.replace("/(auth)/login");
      }
    }, 8000);

    return () => clearTimeout(fallback);
  }, [isAuthenticated, isOAuthProcessing, router, user]);

  return <LoadingSpinner fullScreen size="large" />;
}
