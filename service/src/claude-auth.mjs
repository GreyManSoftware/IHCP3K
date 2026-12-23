// Discard account metadata and diagnostics at the process boundary. The
// notifier must never switch from a Claude subscription to API billing.
export function claudeAuthFailure(code, stdout) {
  let status;
  try { status = JSON.parse(stdout); } catch { return 'claude_auth_unavailable'; }
  if (code === 0 && status?.loggedIn === true && status.authMethod === 'claude.ai') return null;
  if ((code === 1 && status?.loggedIn === false) || (code === 0 && status?.loggedIn === true))
    return 'claude_login_required';
  return 'claude_auth_unavailable';
}
