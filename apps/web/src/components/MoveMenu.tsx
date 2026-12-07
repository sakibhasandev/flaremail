import { FolderInput } from "./icons";
import type { Folder } from "@flaremail/api";
import { folderPathLabel, sortFolders } from "../lib/format";
import { IconButton, Menu, MenuItem, MenuTrigger } from "./ui";

export function MoveMenu({
  folders,
  exclude,
  onPick,
}: {
  folders: Folder[];
  exclude?: number;
  onPick: (f: Folder) => void;
}) {
  return (
    <Menu
      align="end"
      trigger={
        <IconButton round label="Move to…" render={<MenuTrigger />}>
          <FolderInput className="size-5" />
        </IconButton>
      }
    >
      {sortFolders(folders)
        .filter((f) => f.id !== exclude && f.role !== "drafts")
        .map((f) => (
          <MenuItem key={f.id} onClick={() => onPick(f)}>
            {folderPathLabel(f)}
          </MenuItem>
        ))}
    </Menu>
  );
}
