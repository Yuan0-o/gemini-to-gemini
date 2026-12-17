/**
 * Pure, dependency-free Gemini / Google authentication state classification helpers.
 * Shared by slot-login-wizard.mjs, slot-pool.mjs, and slot-conversations.mjs.
 */

const COMPANION_AUTH_COOKIE_NAMES = new Set([
  "SID",
  "SAPISID",
  "HSID",
  "SSID",
  "APISID",
  "__Secure-1PSIDTS",
  "__Secure-3PSID",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
  "__Secure-3PSIDTS",
]);

const GOOGLE_AUTH_PATH_RE = /\b(ServiceLogin|accountchooser|signin\/v[23]|Logout|challenge)\b/i;
const GEMINI_GATE_PATH_RE = /^\/(?:about|faq|privacy|terms|sorry)(?:\/|$)/i;

export function parseUrlSafe(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

export function isGeminiAppUrl(rawUrl) {
  const parsed = parseUrlSafe(rawUrl);
  if (!parsed) return false;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "gemini.google.com" || host.endsWith(".gemini.google.com");
}

export function isGoogleAuthUrl(rawUrl) {
  const parsed = parseUrlSafe(rawUrl);
  if (!parsed) return false;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "accounts.google.com" ||
    host.endsWith(".accounts.google.com") ||
    host === "accounts.youtube.com" ||
    host === "myaccount.google.com" ||
    host === "consent.google.com" ||
    host === "consent.youtube.com"
  ) {
    return true;
  }
  return GOOGLE_AUTH_PATH_RE.test(parsed.pathname || "");
}

function isCookieDomainAllowed(domainRaw) {
  const domain = String(domainRaw || "").trim().toLowerCase().replace(/^\./, "");
  if (!domain) return true;
  return (
    domain === "google.com" ||
    domain.endsWith(".google.com") ||
    domain === "googleusercontent.com" ||
    domain.endsWith(".googleusercontent.com")
  );
}

function isValidCookieValue(rawValue) {
  const val = String(rawValue ?? "").trim();
  if (!val) return false;
  const lower = val.toLowerCase();
  if (lower === "deleted" || lower === "null") return false;
  return val.length > 10;
}

export function hasValidGeminiAuthCookies(cookies, nowMs = Date.now()) {
  if (!Array.isArray(cookies) || cookies.length === 0) {
    return { hasPsid: false, hasCompanionAuthCookie: false, expiredPsid: false };
  }

  let hasPsid = false;
  let hasCompanionAuthCookie = false;
  let sawExpiredPsid = false;

  for (const c of cookies) {
    if (!c || typeof c !== "object") continue;
    const name = String(c.name || "").trim();
    if (!name) continue;
    if (!isCookieDomainAllowed(c.domain)) continue;

    const expSec = Number(c.expires);
    const isExpired = Number.isFinite(expSec) && expSec > 0 && expSec * 1000 <= nowMs;
    const validValue = isValidCookieValue(c.value);

    if (name === "__Secure-1PSID") {
      if (isExpired) {
        sawExpiredPsid = true;
      } else if (validValue) {
        hasPsid = true;
      }
      continue;
    }

    if (COMPANION_AUTH_COOKIE_NAMES.has(name) && !isExpired && validValue) {
      hasCompanionAuthCookie = true;
    }
  }

  return {
    hasPsid,
    hasCompanionAuthCookie,
    expiredPsid: sawExpiredPsid && !hasPsid,
  };
}

export function classifyGeminiLoginState({
  url = "",
  title = "",
  cookies = [],
  domInfo = {},
  nowMs = Date.now(),
} = {}) {
  const info = domInfo && typeof domInfo === "object" ? domInfo : {};
  const effectiveUrl = String(url || info.url || "").trim();
  const effectiveTitle = String(title || info.title || "").trim();
  const cookieState = hasValidGeminiAuthCookies(cookies, nowMs);

  const onGemini = isGeminiAppUrl(effectiveUrl);
  const onGoogleAuth = isGoogleAuthUrl(effectiveUrl);
  const parsed = parseUrlSafe(effectiveUrl);
  const pathname = parsed ? parsed.pathname || "/" : "";
  const isSorry = Boolean(info.isSorry) || /\/sorry\//i.test(effectiveUrl);
  const isMarketingOrGate = onGemini && GEMINI_GATE_PATH_RE.test(pathname);

  const cleanAccount = String(info.googleAccount || "").trim();
  const isInvalidAccountLabel =
    !cleanAccount ||
    /\b(not signed in|signed out)\b|未登录|已退出/i.test(cleanAccount) ||
    /^(google\s*account|google\s*账号|google\s*账户|account)$/i.test(cleanAccount);
  const hasAccountLabel = !isInvalidAccountLabel;
  const hasAccountButton =
    info.hasAccountButton !== undefined ? Boolean(info.hasAccountButton) : hasAccountLabel;
  const hasSignInButton = Boolean(info.hasSignInButton || info.hasSignInBtn);
  const hasSignInLink = Boolean(info.hasSignInLink);
  const hasComposer = Boolean(info.hasComposer);
  const hasAuthGateText = Boolean(info.hasAuthGateText);
  const hasDomError = Boolean(info.error);

  const hasAuthenticatedDomProof =
    (hasAccountButton && hasAccountLabel) ||
    (hasComposer && (hasAccountButton || cookieState.hasCompanionAuthCookie));

  // Rule 3: Strict Authenticated Proof on Gemini
  if (
    onGemini &&
    !onGoogleAuth &&
    !isSorry &&
    !isMarketingOrGate &&
    !hasDomError &&
    !hasSignInButton &&
    !hasSignInLink &&
    !hasAuthGateText &&
    !info.hasCaptchaEl &&
    !info.captchaTextMatch &&
    !info.passkeyOnlyMatch &&
    cookieState.hasPsid &&
    hasAuthenticatedDomProof
  ) {
    return {
      isSignedIn: true,
      state: "signed_in",
      reason: "gemini_authenticated",
      heading: "Google sign-in complete",
      hint: cleanAccount || "Signed in to Gemini",
      googleAccount: cleanAccount || "Google Account Active",
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  // Interactive wizard sub-states (always non-signed_in)
  if (info.hasCaptchaEl || info.captchaTextMatch || info.passkeyOnlyMatch || isSorry) {
    const reason = info.hasCaptchaEl
      ? "Google is asking for a CAPTCHA / human verification"
      : info.passkeyOnlyMatch
        ? "Google is asking for passkey / security key verification"
        : info.errorText || "Google triggered a security block or human verification";
    return {
      isSignedIn: false,
      state: "captcha_detected",
      reason,
      heading: info.h1 || "Manual human verification required",
      hint: info.errorText || info.subText || reason,
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.hasEmailInput) {
    return {
      isSignedIn: false,
      state: "email",
      reason: "google_email_input",
      heading: info.h1 || "Sign in to your Google Account",
      hint: info.subText || "Enter your Google email or phone number",
      errorText: info.errorText || "",
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.hasPassInput) {
    return {
      isSignedIn: false,
      state: "password",
      reason: "google_password_input",
      heading: info.h1 || "Enter your password",
      hint: info.subText || "Enter the password for this Google Account (submitted in memory only; never stored or logged)",
      errorText: info.errorText || "",
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.promptNumber) {
    return {
      isSignedIn: false,
      state: "prompt_number",
      reason: "google_prompt_number",
      number: info.promptNumber,
      heading: info.h1 || "Confirm sign-in on your phone",
      hint: info.subText || `Tap "Yes" on the Google prompt on your phone and select the number ${info.promptNumber}`,
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.hasCodeInput) {
    return {
      isSignedIn: false,
      state: "code",
      reason: "google_2fa_code",
      heading: info.h1 || "2-Step Verification",
      hint: info.subText || "Enter the 6-digit verification code you received (authenticator / SMS / email / backup code)",
      errorText: info.errorText || "",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (Array.isArray(info.challengeOptions) && info.challengeOptions.length > 0) {
    return {
      isSignedIn: false,
      state: "choose_method",
      reason: "google_choose_method",
      heading: info.h1 || "Choose a verification method",
      hint: info.subText || "Choose a method to complete Google 2-Step Verification",
      options: info.challengeOptions,
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (Array.isArray(info.interstitialActions) && info.interstitialActions.length > 0) {
    return {
      isSignedIn: false,
      state: "interstitial",
      reason: "google_interstitial",
      heading: info.h1 || "Sign-in confirmation",
      hint: info.subText || "Google is showing a confirmation page. Click the button below to continue.",
      actions: info.interstitialActions,
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  // Rule 1: Google Auth Host / Chooser / ServiceLogin / Logout
  if (onGoogleAuth) {
    const authCopy = `${effectiveTitle} ${info.h1 || ""} ${info.subText || ""}`;
    if (
      /accountchooser/i.test(pathname) ||
      /已退出|选择账号|choose an account|signed out/i.test(authCopy)
    ) {
      return {
        isSignedIn: false,
        state: "waiting",
        reason: "google_account_chooser",
        heading: info.h1 || "Choose or sign in to a Google Account again in the browser",
        hint:
          info.subText ||
          info.errorText ||
          "You are on the Google account chooser page (you may have been signed out). Click an account to verify again.",
        canTryAnotherWay: Boolean(info.canTryAnotherWay),
        url: effectiveUrl,
        cookies: cookieState,
      };
    }
    if (/ServiceLogin|signin/i.test(pathname)) {
      return {
        isSignedIn: false,
        state: "waiting",
        reason: "google_signin_page",
        heading: info.h1 || "Complete Google sign-in in the browser",
        hint:
          info.subText ||
          info.errorText ||
          "You are on the Google sign-in page. Complete account verification and wait for the redirect to Gemini.",
        canTryAnotherWay: Boolean(info.canTryAnotherWay),
        url: effectiveUrl,
        cookies: cookieState,
      };
    }
    if (/Logout/i.test(pathname)) {
      return {
        isSignedIn: false,
        state: "waiting",
        reason: "google_logout_page",
        heading: info.h1 || "Google Account signed out",
        hint: info.subText || "Please sign in to your Google Account again to continue using Gemini.",
        canTryAnotherWay: Boolean(info.canTryAnotherWay),
        url: effectiveUrl,
        cookies: cookieState,
      };
    }
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "google_auth_page",
      heading: info.h1 || "Waiting for Google sign-in verification...",
      hint: info.subText || info.errorText || "Please complete Google verification in the remote interactive browser.",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  // Rule 2: Explicit Sign-Out Guard on Gemini
  if (onGemini && (hasSignInButton || hasSignInLink)) {
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "gemini_sign_in_prompt",
      heading: info.h1 || "Gemini is not signed in to a Google Account yet",
      hint: info.subText || "A Gemini sign-in entry was detected. Click \"Sign in\" and complete Google Account verification.",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (isMarketingOrGate) {
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "gemini_gate_page",
      heading: info.h1 || "Guiding you into Gemini...",
      hint: info.subText || "Please complete the confirmation in the browser and open the Gemini home page.",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (hasAuthGateText) {
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "gemini_auth_gate",
      heading: info.h1 || "Gemini requires sign-in verification",
      hint: info.subText || "Please complete Google Account sign-in, then open Gemini.",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  const fallbackReason = !onGemini
    ? "non_gemini_url"
    : cookieState.expiredPsid
      ? "expired_auth_cookies"
      : !cookieState.hasPsid
        ? "missing_auth_cookies"
        : "missing_authenticated_dom";

  return {
    isSignedIn: false,
    state: "waiting",
    reason: fallbackReason,
    heading: info.h1 || "Waiting for the Google page to respond...",
    hint: info.subText || info.errorText || "You can complete sign-in directly in the remote interactive browser view.",
    canTryAnotherWay: Boolean(info.canTryAnotherWay),
    url: effectiveUrl,
    cookies: cookieState,
  };
}
