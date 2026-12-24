import { useId, type ReactNode } from "react";
import {
  AlarmClock, ArrowBigUp, ArrowDown, ArrowLeft, ArrowUp, BadgeCheck, Bot, Boxes, Cable, Camera, Check, ChevronDown, ChevronRight, CircleAlert,
  CircleCheck, CircleDashed, CirclePause, CirclePlay, CirclePlus, CircleUserRound, CircleX, Clock, Columns3, Compass, Copy, CopyPlus,
  Download, Ellipsis, ExternalLink, Eye, EyeOff, File, Folder, FolderPlus, Gauge, GitBranch, GitMerge, Globe, Hash, History,
  Icon as Svg, Image, Images, Inbox, Info, KeyRound, Laptop, LoaderCircle, LogOut, Mail, Menu, MessageSquare, MessageSquareText,
  MessagesSquare, Newspaper, OctagonAlert, OctagonX, PanelLeft, PanelRight, Paperclip, Pencil, Pin, PinOff, Plug, Plus, RotateCw,
  Search, Send, Server, Settings, Settings2, ShieldCheck, Square, SquarePen, Trash2, TriangleAlert, UserMinus, UserPlus, Users,
  Waypoints, X, type IconNode, type LucideProps,
} from "lucide-react";

// One icon per thing, the same on the iPhone, in LM.app and on the web page (task 790). The iPhone leads: `ios` is the
// SF Symbol it shows. Apple licenses SF Symbols only for apps on Apple systems (Xcode and Apple SDKs Agreement, 2.10), so
// the page never carries them. `icon` is the closest Lucide icon, or one drawn below in Lucide's style.
// To show one: <Icon name="queue"/>. A new icon on either side starts with a line here; tests/icons.test.tsx compares both.

type Drawn = (props:LucideProps) => ReactNode;
const draw = (name:string, iconNode:IconNode):Drawn => function Outline({ className = "", ...props }) {
  return <Svg iconNode={iconNode} className={"lucide-lm-" + name + " " + className} {...props}/>;
};
// A filled shape with its sign cut out, so the sign shows whatever is behind the icon.
const solid = (name:string, body:string, sign:string, gap = 2):Drawn => function Solid({ className = "", ...props }) {
  const id = useId();
  return <Svg iconNode={[]} className={"lucide-lm-" + name + " " + className} aria-hidden="true" {...props}>
    <mask key="mask" id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <path d="M0 0h24v24H0z" fill="#fff" stroke="none"/><path d={sign} stroke="#000" strokeWidth={gap}/></mask>
    <path key="body" d={body} fill="currentColor" mask={`url(#${id})`}/>
  </Svg>;
};

const shield = "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z";
const ring = "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z";
const bolt = "m6.5 14 3.5-4 4 4 3.5-4";
const person:IconNode = [["path", { d:"M22 12a10 10 0 1 0-10 10", key:"ring" }], ["circle", { cx:"12", cy:"10", r:"4", key:"head" }],
  ["path", { d:"M6 20a6 6 0 0 1 6.5-5.98", key:"shoulders" }]];

const HandSolid = solid("hand", "M6 14V6a2 2 0 0 1 4 0V4a2 2 0 0 1 4 0v2a2 2 0 0 1 4 0v2a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82z",
  "M10 0v11M14 0v11M18 0v11", 1.25);
const QuestionSolid = solid("question", "M22 17a2 2 0 0 1-2 2H6.83a2 2 0 0 0-1.42.59l-2.2 2.2A.71.71 0 0 1 2 21.29V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
  "M9.09 8a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 16h.01");
const TriangleAlertSolid = solid("warning", "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3", "M12 9v4M12 17h.01");
const ShieldCheckSolid = solid("shield-check", shield, "m8.5 12 2.5 2.5 4.75-5");
const ShieldXSolid = solid("shield-x", shield, "m15 9-6 6m0-6 6 6");
const CircleCheckSolid = solid("circle-check", ring, "m8 12.5 2.75 2.75L16 9.5");
const CircleXSolid = solid("circle-x", ring, "m15 9-6 6m0-6 6 6");
const OctagonXSolid = solid("octagon-x", "M2.59 16.73A2 2 0 0 1 2 15.31V8.69a2 2 0 0 1 .59-1.42l4.68-4.68A2 2 0 0 1 8.69 2h6.62a2 2 0 0 1 1.42.59l4.68 4.68A2 2 0 0 1 22 8.69v6.62a2 2 0 0 1-.59 1.42l-4.68 4.68a2 2 0 0 1-1.42.59H8.69a2 2 0 0 1-1.42-.59z",
  "m15 9-6 6m0-6 6 6");
const BoltCircleSolid = solid("bolt-circle-solid", ring, bolt);
const BoltCircle = draw("bolt-circle", [["circle", { cx:"12", cy:"12", r:"10", key:"ring" }], ["path", { d:bolt, key:"bolt" }]]);
const ZapSolid = draw("bolt", [["path", { fill:"currentColor", key:"bolt",
  d:"M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" }]]);
const ShieldHalfSolid = draw("shield-half", [["path", { d:shield, key:"shield" }],
  ["path", { fill:"currentColor", stroke:"none", key:"half", d:"M12 2c-.27 0-.54.1-.76.28C9.5 3.8 7 5 5 5a1 1 0 0 0-1 1v7c0 5 3.5 7.5 7.67 8.94.1.04.22.06.33.06z" }]]);
const WifiAlert = draw("wifi-alert", [["path", { d:"M2 8.82a15 15 0 0 1 6.4-3.38M15.6 5.44A15 15 0 0 1 22 8.82", key:"far" }],
  ["path", { d:"M5 12.86a10 10 0 0 1 3.4-2.19M15.6 10.67a10 10 0 0 1 3.4 2.19", key:"near" }], ["path", { d:"M12 4v11.5M12 20h.01", key:"alert" }]]);
const MoonZ = draw("moon-z", [["path", { key:"moon",
  d:"M20.99 12.49a9 9 0 1 1-9.48-9.48c.41-.02.62.46.4.8a6 6 0 0 0 8.27 8.27c.35-.21.83 0 .81.41" }], ["path", { d:"M17 2h4l-4 5h4", key:"z" }]]);
const Exclamation2 = draw("exclamation-2", [["path", { d:"M8 4v10M8 19h.01M16 4v10M16 19h.01", key:"marks" }]]);
const Swap = draw("swap", [["path", { d:"M5.5 20V7.25a3.25 3.25 0 0 1 6.5 0v9.5a3.25 3.25 0 0 0 6.5 0V4", key:"line" }],
  ["path", { d:"m2.5 17 3 3 3-3M15.5 7l3-3 3 3", key:"heads" }]]);
const ImageAlert = draw("image-alert", [["path", { d:"M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5", key:"frame" }],
  ["path", { d:"m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21", key:"hill" }], ["circle", { cx:"9", cy:"9", r:"2", key:"sun" }],
  ["path", { d:"M19 2v3.5M19 9h.01", key:"alert" }]]);
const FolderQuestion = draw("folder-question", [["path", { key:"folder",
  d:"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z" }],
  ["path", { d:"M10.1 11a2 2 0 0 1 3.86.6c0 1.3-1.96 2-1.96 2M12 16.5h.01", key:"question" }]]);
const PersonPlus = draw("person-plus", [...person, ["path", { d:"M19 15.5v6M16 18.5h6", key:"plus" }]]);
const PersonCheck = draw("person-check", [...person, ["path", { d:"m16 19 2 2 4-4", key:"check" }]]);
const PersonAlert = draw("person-alert", [...person, ["path", { d:"M19 15v3.5M19 22h.01", key:"alert" }]]);
const PersonKey = draw("person-key", [["circle", { cx:"9", cy:"7", r:"4", key:"head" }], ["path", { d:"M3 20a6 6 0 0 1 9-5.2", key:"shoulders" }],
  ["circle", { cx:"18", cy:"14", r:"2", key:"bow" }], ["path", { d:"M18 16v6M18 19.5h2", key:"blade" }]]);

// What the iPhone's colors mean: attention (orange) waits for someone, ok (green) runs or went well, bad (red) failed.
export type Tone = "attention" | "ok" | "bad";
type Entry = { ios:string; icon:Drawn | typeof Plus; tone?:Tone; desktopOnly?:true };

export const icons = {
  // Places
  queue:{ ios:"rectangle.split.3x1", icon:Columns3 },
  messageBoard:{ ios:"newspaper", icon:Newspaper },
  approvals:{ ios:"checkmark.shield", icon:ShieldCheck },
  accounts:{ ios:"person.crop.circle", icon:CircleUserRound },
  connection:{ ios:"network", icon:Globe },                      // LM reached directly by its address
  remoteConnection:{ ios:"globe", icon:Globe },
  connect:{ ios:"point.3.connected.trianglepath.dotted", icon:Waypoints },   // before any connection exists
  folder:{ ios:"folder", icon:Folder },
  thisComputer:{ ios:"laptopcomputer", icon:Laptop },
  machine:{ ios:"server.rack", icon:Server },

  // Chats
  session:{ ios:"bubble.left.and.bubble.right", icon:MessagesSquare },
  emptyChat:{ ios:"bubble.left.and.text.bubble.right", icon:MessagesSquare },
  openChat:{ ios:"bubble.left", icon:MessageSquare },
  note:{ ios:"text.bubble", icon:MessageSquareText },            // a note on a task

  // What waits for the owner
  needsYou:{ ios:"hand.raised.fill", icon:HandSolid, tone:"attention" },
  asksYou:{ ios:"questionmark.bubble.fill", icon:QuestionSolid },
  approvalsWaiting:{ ios:"checkmark.shield.fill", icon:ShieldCheckSolid, tone:"attention" },
  approval:{ ios:"shield.lefthalf.filled", icon:ShieldHalfSolid, tone:"attention" },
  approved:{ ios:"checkmark.shield.fill", icon:ShieldCheckSolid, tone:"ok" },
  denied:{ ios:"xmark.shield.fill", icon:ShieldXSolid, tone:"bad" },

  // The states of a task (task 714): these, waiting, needsYou, statusDone and statusCancelled
  inProgress:{ ios:"bolt.horizontal.circle", icon:BoltCircle },

  // One task's status
  status:{ ios:"arrow.triangle.swap", icon:Swap },               // the Status menu, and a status change
  statusQueued:{ ios:"tray", icon:Inbox },
  statusInProgress:{ ios:"play.circle", icon:CirclePlay },
  statusBlocked:{ ios:"exclamationmark.octagon", icon:OctagonAlert },
  statusInReview:{ ios:"eye", icon:Eye },
  statusDone:{ ios:"checkmark.circle", icon:CircleCheck },
  statusPaused:{ ios:"pause.circle", icon:CirclePause },
  statusCancelled:{ ios:"xmark.circle", icon:CircleX },
  statusOther:{ ios:"circle.dashed", icon:CircleDashed },
  stalled:{ ios:"exclamationmark.triangle", icon:TriangleAlert, tone:"attention" },   // steps that aren't moving
  urgent:{ ios:"exclamationmark.2", icon:Exclamation2, tone:"bad" },
  high:{ ios:"exclamationmark.2", icon:Exclamation2, tone:"attention" },
  taskNumber:{ ios:"number", icon:Hash },
  taskMissing:{ ios:"questionmark.folder", icon:FolderQuestion },
  message:{ ios:"envelope", icon:Mail },
  result:{ ios:"checkmark.seal", icon:BadgeCheck },
  created:{ ios:"plus.circle", icon:CirclePlus },

  // States
  working:{ ios:"bolt.fill", icon:ZapSolid, tone:"ok" },
  waiting:{ ios:"clock", icon:Clock },                           // sent, or waiting for something that isn't the owner
  offline:{ ios:"moon.zzz", icon:MoonZ },
  connectionProblem:{ ios:"wifi.exclamationmark", icon:WifiAlert, tone:"bad" },
  warning:{ ios:"exclamationmark.triangle.fill", icon:TriangleAlertSolid, tone:"bad" },
  problem:{ ios:"exclamationmark.triangle", icon:TriangleAlert },
  invalid:{ ios:"exclamationmark.circle", icon:CircleAlert, tone:"bad" },             // a field that needs a change
  failed:{ ios:"xmark.octagon.fill", icon:OctagonXSolid, tone:"bad" },
  stopsSetup:{ ios:"xmark.octagon", icon:OctagonX, tone:"bad" },
  succeeded:{ ios:"checkmark.circle.fill", icon:CircleCheckSolid, tone:"ok" },
  cancelled:{ ios:"xmark.circle", icon:CircleX },
  refused:{ ios:"xmark.circle.fill", icon:CircleXSolid, tone:"bad" },                 // a decision that came out as Denied
  info:{ ios:"info.circle", icon:Info },
  noAccess:{ ios:"person.crop.circle.badge.exclamationmark", icon:PersonAlert },
  ownerNeeded:{ ios:"person.badge.key", icon:PersonKey, tone:"attention" },

  // Actions
  add:{ ios:"plus", icon:Plus },
  newSession:{ ios:"square.and.pencil", icon:SquarePen },
  newTask:{ ios:"plus.rectangle.on.rectangle", icon:CopyPlus },  // in a menu; the Queue's own button is `add`
  retry:{ ios:"arrow.clockwise", icon:RotateCw },                // also Refresh
  copy:{ ios:"doc.on.doc", icon:Copy },
  close:{ ios:"xmark", icon:X },                                 // also Dismiss, Deny
  confirm:{ ios:"checkmark", icon:Check },
  remove:{ ios:"trash", icon:Trash2 },
  removeImage:{ ios:"xmark.circle.fill", icon:CircleXSolid },
  rename:{ ios:"pencil", icon:Pencil },
  connectMachine:{ ios:"bolt.horizontal.circle.fill", icon:BoltCircleSolid, tone:"ok" },
  disconnectMachine:{ ios:"bolt.horizontal.circle", icon:BoltCircle },
  install:{ ios:"square.and.arrow.down", icon:Download },
  claudeSignIn:{ ios:"person.crop.circle.badge.plus", icon:PersonPlus },
  signIn:{ ios:"person.crop.circle.badge.checkmark", icon:PersonCheck },
  browser:{ ios:"safari", icon:Compass },
  open:{ ios:"chevron.right", icon:ChevronRight },
  // On the page the round button is the circle.
  send:{ ios:"arrow.up.circle.fill", icon:ArrowUp },
  stop:{ ios:"stop.circle.fill", icon:Square },
  attach:{ ios:"plus.circle.fill", icon:Plus },

  // Images
  image:{ ios:"photo", icon:Image },
  images:{ ios:"photo.on.rectangle", icon:Images },
  imageMissing:{ ios:"photo.badge.exclamationmark", icon:ImageAlert },
  camera:{ ios:"camera", icon:Camera },

  // Only the desktop has these. `ios` is the symbol to use if the iPhone gets the place.
  monitors:{ ios:"alarm", icon:AlarmClock, desktopOnly:true },
  agents:{ ios:"person.3", icon:Bot, desktopOnly:true },
  models:{ ios:"shippingbox", icon:Boxes, desktopOnly:true },
  mcpServers:{ ios:"powerplug", icon:Plug, desktopOnly:true },
  connections:{ ios:"cable.connector", icon:Cable, desktopOnly:true },
  teammates:{ ios:"person.2", icon:Users, desktopOnly:true },
  keys:{ ios:"key", icon:KeyRound, desktopOnly:true },
  settings:{ ios:"gearshape", icon:Settings, desktopOnly:true },
  history:{ ios:"clock.arrow.circlepath", icon:History, desktopOnly:true },
  branch:{ ios:"arrow.triangle.branch", icon:GitBranch, desktopOnly:true },
  merge:{ ios:"arrow.triangle.merge", icon:GitMerge, desktopOnly:true },
  limited:{ ios:"exclamationmark.circle", icon:CircleAlert, tone:"bad", desktopOnly:true },   // the iPhone says it in red text
  effort:{ ios:"gauge", icon:Gauge, desktopOnly:true },
  capacity:{ ios:"gauge", icon:Gauge, desktopOnly:true },
  teamJob:{ ios:"paperplane", icon:Send, desktopOnly:true },
  file:{ ios:"doc", icon:File, desktopOnly:true },
  search:{ ios:"magnifyingglass", icon:Search, desktopOnly:true },
  pin:{ ios:"pin", icon:Pin, desktopOnly:true },
  unpin:{ ios:"pin.slash", icon:PinOff, desktopOnly:true },
  addProject:{ ios:"folder.badge.plus", icon:FolderPlus, desktopOnly:true },
  addTeammate:{ ios:"person.badge.plus", icon:UserPlus, desktopOnly:true },
  removeTeammate:{ ios:"person.badge.minus", icon:UserMinus, desktopOnly:true },
  configure:{ ios:"slider.horizontal.2.square", icon:Settings2, desktopOnly:true },
  signOut:{ ios:"rectangle.portrait.and.arrow.right", icon:LogOut, desktopOnly:true },
  resend:{ ios:"paperplane", icon:Send, desktopOnly:true },
  dropFiles:{ ios:"paperclip", icon:Paperclip, desktopOnly:true },
  vote:{ ios:"arrowshape.up", icon:ArrowBigUp, desktopOnly:true },
  show:{ ios:"eye", icon:Eye, desktopOnly:true },
  hide:{ ios:"eye.slash", icon:EyeOff, desktopOnly:true },
  more:{ ios:"ellipsis", icon:Ellipsis, desktopOnly:true },
  newWindow:{ ios:"arrow.up.right.square", icon:ExternalLink, desktopOnly:true },
  back:{ ios:"arrow.left", icon:ArrowLeft, desktopOnly:true },
  latest:{ ios:"arrow.down", icon:ArrowDown, desktopOnly:true },
  choose:{ ios:"chevron.down", icon:ChevronDown, desktopOnly:true },
  menu:{ ios:"line.3.horizontal", icon:Menu, desktopOnly:true },
  sidebar:{ ios:"sidebar.left", icon:PanelLeft, desktopOnly:true },
  details:{ ios:"sidebar.right", icon:PanelRight, desktopOnly:true },
  loading:{ ios:"progress.indicator", icon:LoaderCircle, desktopOnly:true },   // the iPhone has its own spinner
} satisfies Record<string, Entry>;

export type IconName = keyof typeof icons;

// Decoration unless it gets an aria-label: the control around it has the name. `plain` drops the tone, for an icon on a
// colored ground.
export function Icon({ name, plain, className = "", ...props }:Omit<LucideProps, "name"> & { name:IconName; plain?:boolean }) {
  const { icon:Shape, tone }:Entry = icons[name];
  return <Shape aria-hidden={props["aria-label"] ? undefined : true} className={(tone && !plain ? "icon-" + tone + " " : "") + className} {...props}/>;
}
