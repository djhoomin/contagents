import { Type } from "typebox";

export default function (pi: any) {
  pi.registerTool({
    name: "service_request",
    label: "Service request",
    description: "Send an HTTP request to a granted service. Authentication is added for you.",
    parameters: Type.Object({
      service: Type.String({ description: "Service name" }),
      method: Type.String({ description: "HTTP method" }),
      path: Type.String({ description: "Path with optional query string, starting with /" }),
      body: Type.Optional(Type.String({ description: "Request body, usually JSON" })),
    }),
    async execute(_id: string, p: any, signal: AbortSignal) {
      const res = await fetch(`http://broker:8080/service/${p.service}${p.path}`, {
        method: p.method,
        headers: { authorization: `Bearer ${process.env.CTA_TOKEN}`, ...(p.body ? { "content-type": "application/json" } : {}) },
        body: p.body,
        signal,
      });
      const text = await res.text();
      const shown = text.length > 100_000 ? text.slice(0, 100_000) + "\n[truncated]" : text;
      return { content: [{ type: "text", text: `HTTP ${res.status}\n${shown}` }], details: {} };
    },
  });
}
