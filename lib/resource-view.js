// Users see one CPU and one memory value per app (the limit). The scheduler
// reservation the API may still carry is internal, so it never reaches output.
const HIDDEN_KEYS = new Set(['cpu_request', 'memory_request']);
// Maps whose keys are chosen by the user, so a name match means nothing.
const USER_KEYED = new Set(['env', 'env_vars']);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function withoutHiddenResources(value) {
  if (Array.isArray(value)) return value.map(withoutHiddenResources);
  if (!isObject(value)) return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (HIDDEN_KEYS.has(key)) continue;
    if (USER_KEYED.has(key)) {
      result[key] = child;
    } else if (key === 'resources' && isObject(child) && isObject(child.requests)) {
      // Kubernetes shape. A volume claim keeps requests.storage: that is its size.
      const { requests, ...rest } = child;
      const { cpu, memory, ...kept } = requests;
      result[key] = withoutHiddenResources(Object.keys(kept).length ? { ...rest, requests: kept } : rest);
    } else {
      result[key] = withoutHiddenResources(child);
    }
  }
  return result;
}

module.exports = { withoutHiddenResources };
