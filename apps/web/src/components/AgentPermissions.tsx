// What an AI agent connected through the MCP server may do, as badges. It can always read.

import type { Permission } from "@flaremail/api";
import { Badge } from "./ui";

export function AgentPermissions({ permissions }: { permissions: Permission[] }) {
  return (
    <>
      <Badge>Read</Badge>
      {permissions.includes("manage") && <Badge>Organize</Badge>}
      {permissions.includes("send") && <Badge tone="warn">Send</Badge>}
    </>
  );
}
