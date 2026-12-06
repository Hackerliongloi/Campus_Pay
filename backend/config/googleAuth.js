function googleConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri || !process.env.JWT_SECRET) return null;
  try {
    const redirect = new URL(redirectUri);
    const local = process.env.NODE_ENV !== 'production' && redirect.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(redirect.hostname);
    if ((!local && redirect.protocol !== 'https:') || redirect.username || redirect.password ||
      redirect.search || redirect.hash || redirect.pathname !== '/api/auth/google/callback') return null;
    return { clientId, clientSecret, redirectUri };
  } catch {
    return null;
  }
}
module.exports = googleConfig;
