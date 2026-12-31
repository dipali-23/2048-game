// The few Firebase calls the referee needs, made with a private service account key.
const LOGIN_KEYS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const HOUR = 3600;

const fromBase64 = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const toBase64Url = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encodeJson = (value) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
const decodeJson = (text) => JSON.parse(new TextDecoder().decode(fromBase64(text)));
const seconds = () => Math.floor(Date.now() / 1000);

let loginKeys = { until: 0, keys: [] };
let access = { until: 0, token: '' };

async function getLoginKey(env, id) {
  if (seconds() >= loginKeys.until || !loginKeys.keys.some((key) => key.kid === id)) {
    const response = await fetch(env.LOGIN_KEYS_URL || LOGIN_KEYS);
    if (!response.ok) throw new Error(`Login keys: ${response.status}`);
    loginKeys = { until: seconds() + HOUR, keys: (await response.json()).keys };
  }
  return loginKeys.keys.find((key) => key.kid === id);
}

// Returns the player's user id, or null if the login isn't valid.
export async function getUser(env, token) {
  let header, claims, signature, signed;
  try {
    const [first, second, third] = token.split('.');
    header = decodeJson(first);
    claims = decodeJson(second);
    signature = fromBase64(third);
    signed = new TextEncoder().encode(`${first}.${second}`);
  } catch {
    return null;
  }
  const project = env.PROJECT;
  const valid =
    header.alg === 'RS256' &&
    claims.aud === project &&
    claims.iss === `https://securetoken.google.com/${project}` &&
    claims.exp > seconds() &&
    claims.iat <= seconds() + 60 &&
    typeof claims.sub === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(claims.sub);
  if (!valid) return null;
  const jwk = await getLoginKey(env, header.kid);
  if (!jwk) return null;
  const { kty, n, e } = jwk;
  const key = await crypto.subtle.importKey('jwk', { kty, n, e }, RSA, false, ['verify']);
  return (await crypto.subtle.verify(RSA, key, signature, signed)) ? claims.sub : null;
}

async function getAccessToken(env) {
  if (seconds() < access.until) return access.token;
  const account = JSON.parse(env.FIREBASE_KEY);
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', fromBase64(pem), RSA, false, ['sign']);
  const unsigned = [
    { alg: 'RS256', typ: 'JWT' },
    {
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: account.token_uri,
      iat: seconds(),
      exp: seconds() + HOUR,
    },
  ].map(encodeJson).join('.');
  const signature = await crypto.subtle.sign(RSA, key, new TextEncoder().encode(unsigned));
  const response = await fetch(account.token_uri, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${toBase64Url(new Uint8Array(signature))}`,
    }),
  });
  if (!response.ok) throw new Error(`Service account: ${response.status}`);
  const { access_token: token, expires_in: lasts } = await response.json();
  access = { token, until: seconds() + lasts - 300 };
  return token;
}

async function call(env, path, options = {}) {
  const base = env.FIRESTORE_URL || 'https://firestore.googleapis.com';
  const root = `projects/${env.PROJECT}/databases/(default)/documents`;
  return fetch(`${base}/v1/${root}${path}`, {
    ...options,
    headers: { authorization: `Bearer ${await getAccessToken(env)}` },
  });
}

const toField = (value) => {
  if (typeof value === 'boolean') return { booleanValue: value };
  if (Number.isInteger(value)) return { integerValue: String(value) };
  return { stringValue: String(value) };
};
const fromField = (field) =>
  'integerValue' in field ? Number(field.integerValue) : Object.values(field)[0];

// Returns { values, version }, or null if there is no such entry.
export async function read(env, path) {
  const response = await call(env, `/${path.split('/').map(encodeURIComponent).join('/')}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Read: ${response.status}`);
  const { fields = {}, updateTime } = await response.json();
  return {
    values: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, fromField(field)])),
    version: updateTime,
  };
}

// Saves an entry with the current time. `version` is what read() returned (or null
// for a new entry): the save fails if someone changed it since then.
// Without `version`, whatever is there gets replaced.
export async function save(env, path, values, version) {
  const write = {
    update: {
      name: `projects/${env.PROJECT}/databases/(default)/documents/${path}`,
      fields: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, toField(value)])),
    },
    updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
  };
  if (version) write.currentDocument = { updateTime: version };
  else if (version === null) write.currentDocument = { exists: false };
  const response = await call(env, ':commit', { method: 'POST', body: JSON.stringify({ writes: [write] }) });
  if (!response.ok) throw new Error(`Save: ${response.status}`);
}
