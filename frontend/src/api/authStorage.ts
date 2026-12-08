/**
 * Auth token storage for the HookRelay Console.
 *
 * Security rationale:
 * - Stored in `window.sessionStorage` rather than `localStorage` so bearer credentials expire when
 *   the browser tab/session closes and do not persist indefinitely on disk across sessions.
 * - Any browser storage (sessionStorage or localStorage) is readable by same-origin scripts if XSS
 *   occurs; therefore, nginx ships a strict Content-Security-Policy and the UI never interpolates
 *   untrusted HTML via `dangerouslySetInnerHTML`.
 */

const API_KEY_STORAGE_KEY = 'hookrelay.api_key';
const MOCK_LOGGED_OUT_KEY = 'hookrelay.mock_logged_out';
export const MOCK_DEFAULT_API_KEY =
  'hrk_mockdemo_bW9ja19kZWZhdWx0X2tleV8zMl9ieXRlc19sb25nMDA';

export function getStoredApiKey(useMock = false): string | null {
  try {
    const existing = window.sessionStorage.getItem(API_KEY_STORAGE_KEY);
    if (existing && existing.trim().length > 0) {
      return existing;
    }
    if (useMock && window.sessionStorage.getItem(MOCK_LOGGED_OUT_KEY) !== 'true') {
      return MOCK_DEFAULT_API_KEY;
    }
    return null;
  } catch {
    return useMock ? MOCK_DEFAULT_API_KEY : null;
  }
}

export function setStoredApiKey(apiKey: string): void {
  try {
    window.sessionStorage.setItem(API_KEY_STORAGE_KEY, apiKey.trim());
    window.sessionStorage.removeItem(MOCK_LOGGED_OUT_KEY);
  } catch {
    // Ignore storage quota / privacy mode errors cleanly.
  }
}

export function clearStoredApiKey(useMock = false): void {
  try {
    window.sessionStorage.removeItem(API_KEY_STORAGE_KEY);
    if (useMock) {
      window.sessionStorage.setItem(MOCK_LOGGED_OUT_KEY, 'true');
    } else {
      window.sessionStorage.removeItem(MOCK_LOGGED_OUT_KEY);
    }
  } catch {
    // Ignore storage access errors cleanly.
  }
}
