/** Exact paths; one that ends in "/" also covers everything below it. */
export const excludesPath = (paths: readonly string[], pathname: string) =>
  paths.some(
    (path) =>
      path === pathname || (path.endsWith("/") && pathname.startsWith(path)),
  );
