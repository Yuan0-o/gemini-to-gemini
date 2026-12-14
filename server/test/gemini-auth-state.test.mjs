import test from "node:test";
import assert from "node:assert/strict";

import {
  parseUrlSafe,
  isGeminiAppUrl,
  isGoogleAuthUrl,
  hasValidGeminiAuthCookies,
  classifyGeminiLoginState,
} from "../src/gemini-auth-state.mjs";

const SCREENSHOT_1_ACCOUNT_CHOOSER_URL =
  "https://accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app&ec=GAZAkgU&followup=https://gemini.google.com/app";

const NOW_MS = 1_780_000_000_000;
const FUTURE_EXPIRES_SEC = Math.floor(NOW_MS / 1000) + 3600;
const PAST_EXPIRES_SEC = Math.floor(NOW_MS / 1000) - 60;

const VALID_PSID_COOKIE = {
  name: "__Secure-1PSID",
  value: "g.a000fake-valid-psid-value-1234567890",
  domain: ".google.com",
  path: "/",
  secure: true,
  expires: FUTURE_EXPIRES_SEC,
};

const VALID_COMPANION_COOKIE = {
  name: "SAPISID",
  value: "fake-sapisid-value-abcdef",
  domain: ".google.com",
  path: "/",
  secure: true,
  expires: FUTURE_EXPIRES_SEC,
};

test("parseUrlSafe / isGeminiAppUrl / isGoogleAuthUrl: strict URL parsing rejects query-param spoofing", () => {
  assert.equal(parseUrlSafe(""), null);
  assert.equal(parseUrlSafe(null), null);
  assert.equal(parseUrlSafe("not a url"), null);
  assert.equal(parseUrlSafe(SCREENSHOT_1_ACCOUNT_CHOOSER_URL)?.hostname, "accounts.google.com");

  const urlCases = [
    { url: SCREENSHOT_1_ACCOUNT_CHOOSER_URL, gemini: false, auth: true },
    { url: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp", gemini: false, auth: true },
    { url: "https://accounts.google.com/v3/signin/challenge/pwd?continue=https://gemini.google.com/app", gemini: false, auth: true },
    { url: "https://accounts.youtube.com/accounts/SetSID?continue=https://gemini.google.com/app", gemini: false, auth: true },
    { url: "https://myaccount.google.com/security", gemini: false, auth: true },
    { url: "https://consent.google.com/m?continue=https://gemini.google.com/app", gemini: false, auth: true },
    { url: "https://consent.youtube.com/m?continue=https://gemini.google.com/app", gemini: false, auth: true },
    { url: "https://evil.example/?continue=https://gemini.google.com/app", gemini: false, auth: false },
    { url: "https://gemini.google.com.evil.example/app", gemini: false, auth: false },
    { url: "javascript:gemini.google.com", gemini: false, auth: false },
    { url: "https://gemini.google.com/app", gemini: true, auth: false },
    { url: "https://gemini.google.com/app/c1234567890", gemini: true, auth: false },
    { url: "https://gemini.google.com/", gemini: true, auth: false },
  ];

  for (const tc of urlCases) {
    assert.equal(isGeminiAppUrl(tc.url), tc.gemini, `isGeminiAppUrl(${tc.url})`);
    assert.equal(isGoogleAuthUrl(tc.url), tc.auth, `isGoogleAuthUrl(${tc.url})`);
  }
});

test("hasValidGeminiAuthCookies: rejects expired, deleted, null, and short __Secure-1PSID cookies", () => {
  const invalidCases = [
    { label: "empty list", cookies: [], expectedPsid: false, expectedExpired: false },
    {
      label: "expired __Secure-1PSID",
      cookies: [{ ...VALID_PSID_COOKIE, expires: PAST_EXPIRES_SEC }],
      expectedPsid: false,
      expectedExpired: true,
    },
    {
      label: "deleted value",
      cookies: [{ ...VALID_PSID_COOKIE, value: "deleted" }],
      expectedPsid: false,
      expectedExpired: false,
    },
    {
      label: "null value",
      cookies: [{ ...VALID_PSID_COOKIE, value: "null" }],
      expectedPsid: false,
      expectedExpired: false,
    },
    {
      label: "short value",
      cookies: [{ ...VALID_PSID_COOKIE, value: "short123" }],
      expectedPsid: false,
      expectedExpired: false,
    },
  ];

  for (const tc of invalidCases) {
    const res = hasValidGeminiAuthCookies(tc.cookies, NOW_MS);
    assert.equal(res.hasPsid, tc.expectedPsid, `${tc.label}: hasPsid`);
    assert.equal(res.expiredPsid, tc.expectedExpired, `${tc.label}: expiredPsid`);
  }

  const validRes = hasValidGeminiAuthCookies([VALID_PSID_COOKIE, VALID_COMPANION_COOKIE], NOW_MS);
  assert.equal(validRes.hasPsid, true);
  assert.equal(validRes.hasCompanionAuthCookie, true);
  assert.equal(validRes.expiredPsid, false);

  const sessionRes = hasValidGeminiAuthCookies(
    [{ ...VALID_PSID_COOKIE, expires: -1 }, { name: "__Secure-1PSIDCC", value: "fake-psidcc-123456", expires: 0 }],
    NOW_MS
  );
  assert.equal(sessionRes.hasPsid, true);
  assert.equal(sessionRes.hasCompanionAuthCookie, true);
  assert.equal(sessionRes.expiredPsid, false);
});

test("classifyGeminiLoginState: reproduces Screenshot 1 accountchooser + stale PSID and enforces strict rules", () => {
  // 1. Exact Screenshot 1 URL + stale __Secure-1PSID -> NEVER signed_in
  const chooserRes = classifyGeminiLoginState({
    url: SCREENSHOT_1_ACCOUNT_CHOOSER_URL,
    title: "选择账号",
    cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
    domInfo: {
      url: SCREENSHOT_1_ACCOUNT_CHOOSER_URL,
      h1: "选择账号",
      subText: "已退出账号",
      hasComposer: false,
      hasSignInButton: false,
      hasSignInLink: false,
    },
    nowMs: NOW_MS,
  });
  assert.equal(chooserRes.isSignedIn, false);
  assert.equal(chooserRes.state, "waiting");
  assert.equal(chooserRes.reason, "google_account_chooser");

  // 2. Signed-out Gemini /app with .ql-editor composer + Sign-in button/link + stale __Secure-1PSID -> NEVER signed_in
  for (const signOutSignal of [
    { hasSignInButton: true, hasSignInLink: false },
    { hasSignInButton: false, hasSignInLink: true },
    { hasSignInButton: true, hasSignInLink: true },
  ]) {
    const signedOutGemini = classifyGeminiLoginState({
      url: "https://gemini.google.com/app",
      cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
      domInfo: {
        url: "https://gemini.google.com/app",
        hasComposer: true,
        hasAccountButton: false,
        googleAccount: "",
        ...signOutSignal,
      },
      nowMs: NOW_MS,
    });
    assert.equal(signedOutGemini.isSignedIn, false);
    assert.equal(signedOutGemini.state, "waiting");
    assert.equal(signedOutGemini.reason, "gemini_sign_in_prompt");
  }

  // 3. Signed-out Gemini /app with .ql-editor + PSID only (no account button, no companion cookie) -> NOT signed in
  const composerOnlyRes = classifyGeminiLoginState({
    url: "https://gemini.google.com/app",
    cookies: [VALID_PSID_COOKIE],
    domInfo: {
      url: "https://gemini.google.com/app",
      hasComposer: true,
      hasAccountButton: false,
      googleAccount: "",
      hasSignInButton: false,
      hasSignInLink: false,
    },
    nowMs: NOW_MS,
  });
  assert.equal(composerOnlyRes.isSignedIn, false);

  // 4. Genuine authenticated Gemini /app with valid PSID + account button + googleAccount -> signed_in
  const genuineByAccount = classifyGeminiLoginState({
    url: "https://gemini.google.com/app",
    cookies: [VALID_PSID_COOKIE],
    domInfo: {
      url: "https://gemini.google.com/app",
      hasAccountButton: true,
      googleAccount: "Google Account: Real User (real@example.com)",
      hasSignInButton: false,
      hasSignInLink: false,
    },
    nowMs: NOW_MS,
  });
  assert.equal(genuineByAccount.isSignedIn, true);
  assert.equal(genuineByAccount.state, "signed_in");

  // 5. Genuine authenticated Gemini /app with valid PSID + composer + companion cookie -> signed_in
  const genuineByComposerAndCompanion = classifyGeminiLoginState({
    url: "https://gemini.google.com/app/c987654",
    cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
    domInfo: {
      url: "https://gemini.google.com/app/c987654",
      hasComposer: true,
      hasAccountButton: false,
      googleAccount: "",
      hasSignInButton: false,
      hasSignInLink: false,
    },
    nowMs: NOW_MS,
  });
  assert.equal(genuineByComposerAndCompanion.isSignedIn, true);
  assert.equal(genuineByComposerAndCompanion.state, "signed_in");

  // 6. Marketing/TOS gates and auth-gate text on gemini.google.com -> NOT signed_in
  for (const gatePath of ["/about", "/faq", "/privacy", "/terms"]) {
    const gateRes = classifyGeminiLoginState({
      url: `https://gemini.google.com${gatePath}`,
      cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
      domInfo: {
        url: `https://gemini.google.com${gatePath}`,
        hasComposer: true,
        hasAccountButton: true,
        googleAccount: "Google Account: Real User (real@example.com)",
      },
      nowMs: NOW_MS,
    });
    assert.equal(gateRes.isSignedIn, false, `Gate path ${gatePath} must never classify as signed_in`);
  }

  const authGateRes = classifyGeminiLoginState({
    url: "https://gemini.google.com/app",
    cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
    domInfo: {
      url: "https://gemini.google.com/app",
      hasComposer: true,
      hasAccountButton: true,
      googleAccount: "real@example.com",
      hasAuthGateText: true,
    },
    nowMs: NOW_MS,
  });
  assert.equal(authGateRes.isSignedIn, false);

  // 7. accounts.google.com /ServiceLogin, /challenge, and interactive wizard sub-states -> isSignedIn: false
  const serviceLoginRes = classifyGeminiLoginState({
    url: "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app",
    cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
    domInfo: { url: "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app" },
    nowMs: NOW_MS,
  });
  assert.equal(serviceLoginRes.isSignedIn, false);
  assert.equal(serviceLoginRes.state, "waiting");
  assert.equal(serviceLoginRes.reason, "google_signin_page");

  const challengeRes = classifyGeminiLoginState({
    url: "https://accounts.google.com/v3/signin/challenge/pwd",
    cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
    domInfo: {
      url: "https://accounts.google.com/v3/signin/challenge/pwd",
      hasPassInput: true,
      h1: "Welcome",
    },
    nowMs: NOW_MS,
  });
  assert.equal(challengeRes.isSignedIn, false);
  assert.equal(challengeRes.state, "password");

  const emailRes = classifyGeminiLoginState({
    url: "https://accounts.google.com/v3/signin/identifier",
    cookies: [],
    domInfo: { url: "https://accounts.google.com/v3/signin/identifier", hasEmailInput: true },
    nowMs: NOW_MS,
  });
  assert.equal(emailRes.isSignedIn, false);
  assert.equal(emailRes.state, "email");

  const captchaRes = classifyGeminiLoginState({
    url: "https://accounts.google.com/v3/signin/challenge/recaptcha",
    cookies: [VALID_PSID_COOKIE],
    domInfo: { url: "https://accounts.google.com/v3/signin/challenge/recaptcha", hasCaptchaEl: true },
    nowMs: NOW_MS,
  });
  assert.equal(captchaRes.isSignedIn, false);
  assert.equal(captchaRes.state, "captcha_detected");

  // 8. HIGH-02 & M3: myaccount.google.com / consent.google.com and bare non-account labels rejected
  for (const authHostUrl of [
    "https://myaccount.google.com/personal-info",
    "https://consent.google.com/m?continue=https://gemini.google.com/app",
  ]) {
    const authRes = classifyGeminiLoginState({
      url: authHostUrl,
      cookies: [VALID_PSID_COOKIE, VALID_COMPANION_COOKIE],
      domInfo: {
        url: authHostUrl,
        hasAccountButton: true,
        googleAccount: "Google Account: Real User (real@example.com)",
      },
      nowMs: NOW_MS,
    });
    assert.equal(authRes.isSignedIn, false, `${authHostUrl} must never classify as signed_in`);
    assert.equal(authRes.state, "waiting");
  }

  for (const bareLabel of ["Google Account", "Not Signed In", "未登录", "已退出", "Google 账号", "Account"]) {
    const bareRes = classifyGeminiLoginState({
      url: "https://gemini.google.com/app",
      cookies: [VALID_PSID_COOKIE],
      domInfo: {
        url: "https://gemini.google.com/app",
        hasAccountButton: true,
        googleAccount: bareLabel,
        hasComposer: false,
      },
      nowMs: NOW_MS,
    });
    assert.equal(bareRes.isSignedIn, false, `Bare account label "${bareLabel}" must NOT pass as valid account proof`);
  }
});
