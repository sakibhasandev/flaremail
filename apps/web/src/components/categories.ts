// Names, icons and colors for mail categories, shared by the inbox tabs, the
// sidebar and the settings.

import { Inbox, Info, MessagesSquare, ShoppingBag, Tag, Users, type IconComponent } from "./icons";
import type { Category } from "@flaremail/api";

export const CATEGORY_META: Record<Category | "primary", { label: string; icon: IconComponent; color: string; badge: string }> = {
  primary: { label: "Primary", icon: Inbox, color: "text-accent", badge: "bg-accent text-accent-fg" },
  promotions: { label: "Promotions", icon: Tag, color: "text-[#188038] dark:text-[#81c995]", badge: "bg-[#188038] text-white" },
  social: { label: "Social", icon: Users, color: "text-[#1a73e8] dark:text-[#8ab4f8]", badge: "bg-[#1a73e8] text-white" },
  updates: { label: "Updates", icon: Info, color: "text-[#e37400] dark:text-[#fdd663]", badge: "bg-[#e37400] text-white" },
  forums: { label: "Forums", icon: MessagesSquare, color: "text-[#9334e6] dark:text-[#d7aefb]", badge: "bg-[#9334e6] text-white" },
  purchases: { label: "Purchases", icon: ShoppingBag, color: "text-[#c5221f] dark:text-[#f28b82]", badge: "bg-[#c5221f] text-white" },
};
