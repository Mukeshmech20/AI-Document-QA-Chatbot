// A fetch() that behaves like a browser for ONE visitor: it stores the session cookie the server sets and sends it back.
export function sessionFetch() {
  let cookie = '';
  const f = async (url, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(url, { ...init, headers });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const pair = c.split(';')[0];
      cookie = pair.endsWith('=') ? '' : pair; // an empty value means "delete the cookie"
    }
    return res;
  };
  f.cookie = () => cookie;
  f.forget = () => { cookie = ''; };
  f.setCookie = value => { cookie = value; };
  return f;
}
