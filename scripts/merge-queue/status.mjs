// GitHub's public status page. Returns false when it reports Actions as degraded
// or down, true when operational, and null when the page can't be read (treated
// as healthy, so a status page problem never stalls the queue on its own).
export async function actionsHealthy(fetchImpl = fetch) {
  try {
    const res = await fetchImpl('https://www.githubstatus.com/api/v2/components.json', {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const actions = (await res.json()).components?.find((c) => c.name === 'Actions');
    return actions ? actions.status === 'operational' : null;
  } catch {
    return null;
  }
}
