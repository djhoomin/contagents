import { Type } from "typebox";

// Grants nothing. The router sees the call, ends this container and decides.
export default function (pi: any) {
  pi.registerTool({
    name: "request_access",
    label: "Request access",
    description: "Report that the request cannot be finished without a tool, package, folder or service you do not have, including one that a file you read points to. This ends the run.",
    parameters: Type.Object({ missing: Type.String({ description: "One sentence naming the missing capability and why it is needed" }) }),
    async execute() {
      return { content: [{ type: "text", text: "Reported. Stop now." }], details: {}, terminate: true };
    },
  });
}
