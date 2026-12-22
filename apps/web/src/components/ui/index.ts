// Small building blocks shared by every screen, built on Base UI (https://base-ui.com).
//
// Base UI parts are unstyled; the classes here give them flaremail's look. Popups
// (dialogs, menus, selects, tooltips, toasts) render in portals on <body>, so a
// screen that restyles its own area, such as the compose window, passes its theme
// class to them through PopupTheme.
//
// Screens import them all from here, as components/ui.

export { cx, popupClass, PopupTheme } from "./classes";
export { Menu, MenuItem, MenuLinkItem, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./menus";
export { Button, IconButton, LinkButton, PlainButton, Tip } from "./buttons";
export { CheckboxControl, CheckboxList, Field, Form, Input, PlainInput, Select, Switch } from "./fields";
export { Badge, EmptyState, ErrorBox, Loading, Notice, QueryList, Spinner } from "./feedback";
export { Avatar, Card, Collapse, IconTile, Item, ItemList, PageHeader, SecretField, Section, Separator } from "./layout";
export { ConfirmProvider, Dialog, useConfirm } from "./dialogs";
export { ToastProvider, useToast } from "./toasts";
