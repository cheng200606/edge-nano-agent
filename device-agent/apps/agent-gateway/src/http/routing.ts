type Handler = (request: Request, params: Record<string, string>) => Promise<Response> | Response;
export function byMethod(methods: Record<string, Handler>): Handler {
  return (req, params) =>
    Object.hasOwn(methods, req.method)
      ? methods[req.method](req, params)
      : Response.json(
          { code: "METHOD_NOT_ALLOWED", message: "Unsupported method." },
          { status: 405, headers: { allow: Object.keys(methods).join(", ") } },
        );
}
export function prefixHttpRoutes(prefix: string, routes: Record<string, Handler>) {
  const entries = Object.entries(routes).map(([path, handler]) => ({
    segments: (prefix + path).split("/"),
    handler,
  }));
  return async (req: Request): Promise<Response | undefined> => {
    const parts = new URL(req.url).pathname.split("/");
    for (const { segments, handler } of entries) {
      if (segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const matches = segments.every((s, i) => {
        if (!s.startsWith(":")) return s === parts[i];
        if (!/^[A-Za-z0-9_-]+$/.test(parts[i])) return false;
        params[s.slice(1)] = parts[i];
        return true;
      });
      if (matches) return handler(req, params);
    }
  };
}
