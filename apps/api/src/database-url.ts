const invalidUrl =
  "Invalid DATABASE_URL: use postgres://, postgresql:// or sqlite:///absolute/path";

// Validate the decoded path too. A URL parser would silently collapse '..'
// and SQLite accepts special filenames for temporary and in-memory databases.
export function validateSqlitePath(path: string): void {
  if (
    !path.startsWith("/") ||
    /[\\\p{Cc}]/u.test(path) ||
    path
      .slice(1)
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || part === ":memory:",
      )
  ) {
    throw new Error(invalidUrl);
  }
}

export function sqlitePath(url: string): string | undefined {
  // Do not include connection strings, credentials or URL parser errors in logs.
  if (!url || url.trim() !== url || /\p{Cc}/u.test(url))
    throw new Error(invalidUrl);
  if (/^postgres(?:ql)?:\/\//i.test(url)) {
    // pg permits credentials with an omitted host for Unix sockets.
    const parsed = URL.parse(
      url.replace(/^(postgres(?:ql)?:\/\/[^/]*@)\//i, "$1localhost/"),
    );
    if (parsed && (parsed.hostname || parsed.pathname.length > 1))
      return undefined;
    throw new Error(invalidUrl);
  }
  if (!/^sqlite:\/\/\//i.test(url) || /[?#]|%2f/i.test(url))
    throw new Error(invalidUrl);
  let path: string;
  try {
    path = decodeURIComponent(url.slice("sqlite://".length));
  } catch {
    throw new Error(invalidUrl);
  }
  validateSqlitePath(path);
  return path;
}
