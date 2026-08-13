export function diffManifests(previous = {}, current = {}) {
  const result = { added: [], modified: [], deleted: [], unchanged: [] };
  for (const file of Object.keys(current).sort()) {
    if (!previous[file]) result.added.push(file);
    else if (previous[file].hash !== current[file].hash || previous[file].size !== current[file].size) result.modified.push(file);
    else result.unchanged.push(file);
  }
  for (const file of Object.keys(previous).sort()) if (!current[file]) result.deleted.push(file);
  return result;
}
