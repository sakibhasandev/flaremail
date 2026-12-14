import { useEffect, useState } from "react";
import { reloadForNewBuild } from "../lib/newBuild";
import { Button, Loading } from "./ui";

/**
 * Shown in place of an error when the page's own code failed to load, as after a deploy
 * (lib/newBuild.ts): loads the page again, or, when that was just tried, offers to.
 */
export function NewBuild() {
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!reloadForNewBuild()) setStuck(true);
  }, []);
  if (!stuck) return <Loading label="Loading the new version of flaremail…" />;
  return (
    <div className="flex flex-col items-center gap-3 p-8 text-center text-sm text-muted">
      <p>flaremail could not load part of this page. It may have just been updated.</p>
      <Button variant="primary" onClick={() => window.location.reload()}>
        Reload
      </Button>
    </div>
  );
}
