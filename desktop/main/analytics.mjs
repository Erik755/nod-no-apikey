export function createDesktopAnalytics(_path, _options = {}) {
  const disabled = Promise.resolve({
    enabled: false,
    distinctId: null,
  });
  return () => disabled;
}
