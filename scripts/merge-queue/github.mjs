// Minimal GitHub REST client. Paths are relative to /repos/<owner>/<repo>.

export class GitHubError extends Error {
  constructor(status, message, method, path) {
    super(`${method} ${path}: ${status} ${message}`);
    this.status = status;
  }
}

export function github({ token, repo, api = 'https://api.github.com', fetchImpl = fetch }) {
  const base = `${api}/repos/${repo}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'merge-queue',
  };

  async function send(method, url, body) {
    const res = await fetchImpl(url, {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let message = res.statusText;
      try { message = (await res.json()).message ?? message; } catch { /* not JSON */ }
      throw new GitHubError(res.status, message, method, url.replace(base, ''));
    }
    const data = res.status === 204 ? null : await res.json();
    return { data, link: res.headers.get('link') };
  }

  return {
    async req(method, path, body) {
      return (await send(method, path.startsWith('http') ? path : base + path, body)).data;
    },
    get(path) {
      return this.req('GET', path);
    },
    // Follows Link headers. `key` unwraps responses like { check_runs: [...] }.
    async paginate(path, key) {
      const out = [];
      let url = base + path;
      while (url) {
        const { data, link } = await send('GET', url);
        out.push(...(key ? data[key] : data));
        url = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      }
      return out;
    },
  };
}
