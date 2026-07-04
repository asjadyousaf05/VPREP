import React, { useState } from "react";
import {
  ActivityIndicator,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import AntDesign from "@expo/vector-icons/AntDesign";
import Ionicons from "@expo/vector-icons/Ionicons";

import { useAuth } from "../../hooks/useAuth";
import { useAuthStore } from "../../stores/auth.store";
import { colors, shadows } from "../../constants/theme";
import { tapHaptic } from "../../lib/haptics";
import VPrepLogo from "../../components/ui/VPrepLogo";

const DEMO_ACCOUNTS = [
  { key: "candidate1", label: "Ahmad Raza", initials: "AR", tone: colors.primary[500], description: "ML/AI candidate" },
  { key: "candidate2", label: "Fatima Malik", initials: "FM", tone: colors.cranberry, description: "Web Dev candidate" },
] as const;

type DemoKey = (typeof DEMO_ACCOUNTS)[number]["key"];
type AuthMode = "login" | "register" | "verify";
type EmailLoadingState = AuthMode | "resend" | null;

export default function LoginScreen() {
  const {
    signInWithGoogle,
    signInWithDemo,
    signInWithEmail,
    registerWithEmail,
    verifyEmailCode,
    resendEmailVerification,
    isGoogleSignInAvailable,
    isSigningIn,
    error,
  } = useAuth();
  const accessMessage = useAuthStore((s) => s.accessMessage);
  const [demoLoading, setDemoLoading] = useState<DemoKey | null>(null);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [mode, setMode] = useState<AuthMode>("login");
  const [emailLoading, setEmailLoading] = useState<EmailLoadingState>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [emailNotice, setEmailNotice] = useState<string | null>(null);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);

  const handleGooglePress = () => {
    tapHaptic();
    signInWithGoogle();
  };

  const handleDemoPress = async (key: DemoKey) => {
    setDemoError(null);
    setDemoLoading(key);
    try {
      tapHaptic();
      await signInWithDemo(key);
    } catch {
      setDemoError("Login failed. Check that the backend is running on port 8000.");
    } finally {
      setDemoLoading(null);
    }
  };

  const switchMode = (nextMode: AuthMode) => {
    tapHaptic();
    setMode(nextMode);
    setEmailError(null);
    setEmailNotice(null);
    setDevCode(null);
    if (nextMode !== "verify") {
      setCode("");
    }
  };

  const validateEmailPassword = () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !/^\S+@\S+\.\S+$/.test(trimmedEmail)) {
      setEmailError("Enter a valid email address.");
      return null;
    }
    if (mode === "register" && displayName.trim().length < 2) {
      setEmailError("Enter your full name.");
      return null;
    }
    if (mode !== "verify") {
      if (password.length < 8) {
        setEmailError("Password must be at least 8 characters.");
        return null;
      }
      if (mode === "register" && (!/[A-Za-z]/.test(password) || !/\d/.test(password))) {
        setEmailError("Use at least one letter and one number in your password.");
        return null;
      }
    }
    return trimmedEmail;
  };

  const handleEmailSubmit = async () => {
    if (emailLoading) return;

    setEmailError(null);
    setEmailNotice(null);
    const trimmedEmail = validateEmailPassword();
    if (!trimmedEmail) return;

    setEmailLoading(mode);
    try {
      if (mode === "login") {
        const challenge = await signInWithEmail(trimmedEmail, password);
        if (challenge) {
          setEmail(challenge.email);
          setMode("verify");
          setCode("");
          setEmailNotice(challenge.message);
          setDevCode(challenge.devVerificationCode ?? null);
        }
        return;
      }

      if (mode === "register") {
        const response = await registerWithEmail({
          displayName: displayName.trim(),
          email: trimmedEmail,
          password,
        });
        setEmail(response.email);
        setMode("verify");
        setCode("");
        setEmailNotice(response.message);
        setDevCode(response.devVerificationCode ?? null);
        return;
      }

      if (code.trim().length !== 6) {
        setEmailError("Enter the 6-digit verification code.");
        return;
      }

      await verifyEmailCode(trimmedEmail, code.trim());
    } catch {
      // useAuth sets the backend-specific error message.
    } finally {
      setEmailLoading(null);
    }
  };

  const handleResendCode = async () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || emailLoading) return;

    setEmailError(null);
    setEmailNotice(null);
    setEmailLoading("resend");
    try {
      const response = await resendEmailVerification(trimmedEmail);
      setEmailNotice(response.message);
      setDevCode(response.devVerificationCode ?? null);
    } catch {
      setEmailError("Could not send a new code. Try again.");
    } finally {
      setEmailLoading(null);
    }
  };

  const isBusy = isSigningIn || demoLoading !== null || emailLoading !== null;
  const displayError = emailError ?? demoError ?? error ?? accessMessage;
  const emailActionLabel =
    mode === "login"
      ? "Sign in"
      : mode === "register"
        ? "Create account"
        : "Verify email";

  return (
    <View className="flex-1 bg-background">
      <SafeAreaView edges={["top"]} style={{ backgroundColor: colors.primary[500] }}>
        <View className="h-[92px] flex-row items-center px-7">
          <VPrepLogo size={52} />
          <Text className="ml-4 text-3xl font-bold text-text-inverse">V-Prep</Text>
        </View>
      </SafeAreaView>

      <ScrollView
        className="flex-1"
        contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 24, paddingVertical: 28 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View
          className="rounded-[32px] border border-border-soft bg-background-card px-6 py-8"
          style={shadows.lift}
        >
          <View className="items-center">
            <VPrepLogo size={88} />
            <Text className="mt-6 text-center text-4xl font-bold text-text-primary">Welcome Back</Text>
            <Text className="mt-3 text-center text-lg leading-7 text-text-secondary">
              Prepare with precision. Lead with confidence.
            </Text>
          </View>

          {displayError ? (
            <View className="mt-6 rounded-2xl border border-danger bg-[#FFEEEE] px-4 py-3">
              <Text className="text-center text-sm font-semibold text-danger">{displayError}</Text>
            </View>
          ) : null}

          <View className="mt-7 flex-row rounded-full bg-background-surface p-1">
            {[
              { key: "login", label: "Sign in" },
              { key: "register", label: "Register" },
            ].map((item) => {
              const active = mode === item.key;
              return (
                <TouchableOpacity
                  key={item.key}
                  accessibilityRole="button"
                  onPress={() => switchMode(item.key as AuthMode)}
                  activeOpacity={0.86}
                  disabled={isBusy}
                  className={`h-11 flex-1 items-center justify-center rounded-full ${
                    active ? "bg-primary-500" : "bg-transparent"
                  }`}
                >
                  <Text
                    className={`text-sm font-bold ${
                      active ? "text-text-inverse" : "text-text-secondary"
                    }`}
                  >
                    {item.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <View className="mt-6">
            {mode === "register" ? (
              <View className="mb-4">
                <Text className="mb-2 text-sm font-semibold text-text-secondary">Full name</Text>
                <TextInput
                  value={displayName}
                  onChangeText={setDisplayName}
                  placeholder="Your name"
                  placeholderTextColor={colors.text.muted}
                  autoCapitalize="words"
                  editable={!isBusy}
                  className="h-14 rounded-2xl border border-border bg-background-surface px-4 text-base text-text-primary"
                />
              </View>
            ) : null}

            <View className="mb-4">
              <Text className="mb-2 text-sm font-semibold text-text-secondary">Email</Text>
              <TextInput
                value={email}
                onChangeText={(value) => setEmail(value.trimStart())}
                placeholder="you@example.com"
                placeholderTextColor={colors.text.muted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                editable={!isBusy && mode !== "verify"}
                className="h-14 rounded-2xl border border-border bg-background-surface px-4 text-base text-text-primary"
              />
            </View>

            {mode === "verify" ? (
              <View className="mb-4">
                <Text className="mb-2 text-sm font-semibold text-text-secondary">Verification code</Text>
                <TextInput
                  value={code}
                  onChangeText={(value) => setCode(value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="000000"
                  placeholderTextColor={colors.text.muted}
                  keyboardType="number-pad"
                  maxLength={6}
                  editable={!isBusy}
                  className="h-14 rounded-2xl border border-border bg-background-surface px-4 text-center text-xl font-bold text-text-primary"
                />
              </View>
            ) : (
              <View className="mb-4">
                <Text className="mb-2 text-sm font-semibold text-text-secondary">Password</Text>
                <View className="h-14 flex-row items-center rounded-2xl border border-border bg-background-surface px-4">
                  <TextInput
                    value={password}
                    onChangeText={setPassword}
                    placeholder="Password"
                    placeholderTextColor={colors.text.muted}
                    secureTextEntry={!passwordVisible}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!isBusy}
                    className="min-w-0 flex-1 text-base text-text-primary"
                  />
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={passwordVisible ? "Hide password" : "Show password"}
                    onPress={() => setPasswordVisible((visible) => !visible)}
                    disabled={isBusy}
                    className="h-10 w-10 items-center justify-center rounded-full"
                  >
                    <Ionicons
                      name={passwordVisible ? "eye-off-outline" : "eye-outline"}
                      size={20}
                      color={colors.text.secondary}
                    />
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {emailNotice ? (
              <View className="mb-4 rounded-2xl border border-border-soft bg-background-elevated px-4 py-3">
                <Text className="text-sm font-semibold text-text-secondary">{emailNotice}</Text>
                {devCode ? (
                  <Text className="mt-2 text-sm font-bold text-primary-500">
                    Local setup code: {devCode}
                  </Text>
                ) : null}
              </View>
            ) : devCode ? (
              <View className="mb-4 rounded-2xl border border-border-soft bg-background-elevated px-4 py-3">
                <Text className="text-sm font-bold text-primary-500">
                  Local setup code: {devCode}
                </Text>
              </View>
            ) : null}

            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={emailActionLabel}
              disabled={isBusy}
              onPress={handleEmailSubmit}
              activeOpacity={0.86}
              className="h-16 flex-row items-center justify-center rounded-full bg-primary-500 px-5 py-4"
              style={[shadows.card, isBusy ? { opacity: 0.72 } : undefined]}
            >
              {emailLoading === mode ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <>
                  <Text className="text-base font-bold text-text-inverse">{emailActionLabel}</Text>
                  <Ionicons name="arrow-forward" size={22} color="#FFFFFF" style={{ marginLeft: 10 }} />
                </>
              )}
            </TouchableOpacity>

            {mode === "verify" ? (
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel="Send a new code"
                onPress={handleResendCode}
                disabled={isBusy}
                activeOpacity={0.8}
                className="mt-3 h-12 items-center justify-center rounded-full"
              >
                {emailLoading === "resend" ? (
                  <ActivityIndicator color={colors.primary[500]} />
                ) : (
                  <Text className="text-sm font-bold text-primary-500">Send a new code</Text>
                )}
              </TouchableOpacity>
            ) : null}
          </View>

          {isGoogleSignInAvailable ? (
            <>
              <View className="my-7 flex-row items-center gap-3">
                <View className="h-px flex-1 bg-border-soft" />
                <Text className="text-xs font-bold uppercase text-text-muted">Or continue</Text>
                <View className="h-px flex-1 bg-border-soft" />
              </View>

              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel="Continue with Google"
                disabled={isBusy}
                onPress={handleGooglePress}
                activeOpacity={0.86}
                className="h-16 flex-row items-center justify-center rounded-full bg-primary-500"
                style={[shadows.card, isBusy ? { opacity: 0.72 } : undefined]}
              >
                {isSigningIn && demoLoading === null ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <>
                    <AntDesign name="google" size={20} color="#FFFFFF" />
                    <Text className="ml-3 text-base font-bold text-text-inverse">Continue with Google</Text>
                    <Ionicons name="arrow-forward" size={22} color="#FFFFFF" style={{ marginLeft: 12 }} />
                  </>
                )}
              </TouchableOpacity>

              <View className="my-7 flex-row items-center gap-3">
                <View className="h-px flex-1 bg-border-soft" />
                <Text className="text-xs font-bold uppercase text-text-muted">Demo accounts</Text>
                <View className="h-px flex-1 bg-border-soft" />
              </View>
            </>
          ) : (
            <View className="my-7 flex-row items-center gap-3">
              <View className="h-px flex-1 bg-border-soft" />
              <Text className="text-xs font-bold uppercase text-text-muted">Demo accounts</Text>
              <View className="h-px flex-1 bg-border-soft" />
            </View>
          )}

          <View className="flex-row flex-wrap gap-3">
            {DEMO_ACCOUNTS.map((account) => {
              const loading = demoLoading === account.key;
              return (
                <TouchableOpacity
                  key={account.key}
                  onPress={() => handleDemoPress(account.key)}
                  disabled={isBusy}
                  activeOpacity={0.8}
                  className="rounded-2xl border border-border-soft bg-background-card p-3"
                  style={{
                    width: "47.5%",
                    opacity: isBusy && !loading ? 0.45 : 1,
                  }}
                >
                  <View className="flex-row items-center gap-3">
                    <View
                      className="h-11 w-11 items-center justify-center rounded-full"
                      style={{ backgroundColor: account.tone }}
                    >
                      {loading ? (
                        <ActivityIndicator color="#FFFFFF" />
                      ) : (
                        <Text className="text-xs font-bold text-text-inverse">{account.initials}</Text>
                      )}
                    </View>
                    <View className="min-w-0 flex-1">
                      <Text numberOfLines={1} className="text-sm font-bold text-text-primary">
                        {account.label}
                      </Text>
                      <Text numberOfLines={1} className="mt-0.5 text-xs text-text-muted">
                        {account.description}
                      </Text>
                    </View>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        <Text className="mt-8 text-center text-xs leading-5 text-text-muted">
          By continuing you agree to V-Prep's Privacy Policy and Terms of Service.
        </Text>
      </ScrollView>
    </View>
  );
}
