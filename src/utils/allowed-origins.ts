/** The frontend origins. CORS and the OAuth return URL use this one list. */
export const ALLOWED_ORIGINS: (string | RegExp)[] = [
  'http://localhost:4000',
  'http://localhost:4200',
  'https://jeufutbol.com.tr',
  'https://www.jeufutbol.com.tr',
  /^https:\/\/[a-zA-Z0-9-]+\.jeufutbol\.com\.tr$/,
  /^http:\/\/[a-zA-Z0-9-]+\.localhost:4200$/,
  /^http:\/\/[a-zA-Z0-9-]+\.localhost:4000$/,
];

export function isAllowedOrigin(origin?: string): boolean {
  if (!origin) return false;
  return ALLOWED_ORIGINS.some((o) => (typeof o === 'string' ? o === origin : o.test(origin)));
}
