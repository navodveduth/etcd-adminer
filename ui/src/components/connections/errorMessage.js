export function connectionErrorMessage(error, fallback) {
  if (error.response?.data?.code === 'invalid_profile') {
    return 'The saved connection name is invalid. Use Edit / repair connection to set a non-empty name of at most 512 UTF-8 bytes, then reauthenticate. Your backend and username have not been removed.';
  }

  if (error.response?.data?.code === 'invalid_backend') {
    return 'This saved backend is no longer configured. Use Edit / repair connection to select the intended backend and reauthenticate. Your profile has been kept; Adminer will not switch environments automatically.';
  }

  if (error.response?.data?.code === 'session_unavailable' || error.response?.status === 429) {
    return 'Adminer could not create a remembered login. Disconnect an unused remembered session or retry later. Your saved profile has been kept; this is not a backend network error.';
  }

  if (error.response?.data?.code === 'timeout' || error.response?.status === 504) {
    return 'Adminer could not reach the configured etcd backend before the timeout. Check VPN connectivity, the backend endpoint and firewall access from the Adminer server. Your credentials have not been verified; this is not an invalid-password response.';
  }

  if (error.response?.data?.code === 'invalid_origin') {
    return 'Adminer rejected this browser origin before checking your credentials. Configure http.publicOrigin to match the browser URL (scheme, hostname and port), then restart Adminer.';
  }

  return error.response?.data?.message ?? fallback;
}
