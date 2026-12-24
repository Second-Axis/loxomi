// #1462 (M4, for #772): member sign-in and member home on shadcn parts, server-rendered in each
// state. The behaviour (typing, Enter, the announced error, arrow keys) is in member-dom.test.tsx.
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import MemberApp, { MemberHome, MemberHomeView, Pending, SignIn, SignInForm } from "../app/member";
import { UIProvider } from "../app/ui";
import type { Project } from "../lib/protocol";

const render = (node: React.ReactNode) => renderToStaticMarkup(<UIProvider>{node}</UIProvider>)
  .replace(/<style[^>]*>[^<]*<\/style>/g, "");
// An element's opening tag, found by an attribute or by its text, without its class attribute.
const tag = (markup: string, pattern: RegExp) => (markup.match(pattern)?.[0] ?? "").replace(/\sclass="[^"]*"/g, "");
const field = (markup: string) => tag(markup, /<input[^>]*name="code"[^>]*>/);
const toggle = (markup: string) => tag(markup, /<button[^>]*aria-controls="[^"]*"[^>]*>/);
const submit = (markup: string) => tag(markup, /<button[^>]*type="submit"[^>]*>[^<]*/);
const radio = (markup: string, label: string) => tag(markup, new RegExp('<[^>]*role="radio"[^>]*>(?:<svg (?:(?!</svg>).)*</svg>)?' + label + "<"));
const project = { id: "w1", name: "Alpha" };

{
  const idle = render(<SignIn project={project} done={() => {}}/>);
  const input = field(idle);
  const id = input.match(/\sid="([^"]+)"/)?.[1] ?? "";
  assert.ok(id, "the code field has an id");
  assert.match(idle, new RegExp('<label[^>]*for="' + id + '"[^>]*>Enrollment code<span aria-hidden="true"[^>]*> \\*</span></label>'));
  assert.match(input, /type="password"/);
  assert.match(input, /\srequired=""/);
  assert.match(input, /autocomplete="one-time-code"/i);
  assert.match(input, /spellcheck="false"/i);
  assert.doesNotMatch(input, /value=|disabled/, "never pre-filled, never disabled");
  const show = toggle(idle);
  assert.match(show, /type="button"/, "the toggle never submits");
  assert.match(show, /aria-pressed="false"/);
  assert.match(show, /aria-label="Show password"/);
  assert.match(show, new RegExp('aria-controls="' + id + '"'));
  assert.match(idle, /aria-label="Show password"[^>]*><svg[^>]*class="lucide lucide-eye"[^>]*aria-hidden="true"/, "an aria-hidden eye while hidden");
  assert.equal(idle.match(/<button[^>]*type="submit"/g)?.length, 1, "one submit button, so Enter in the field submits");
  assert.match(submit(idle), />Sign in$/);
  assert.doesNotMatch(submit(idle), /disabled/);
  assert.doesNotMatch(idle, /role="alert"/);
  assert.doesNotMatch(idle, /mantine-/, "no Mantine parts in the form");
  assert.match(idle, /<form[^>]*autoComplete="off"/i);
  console.log("PASS Sign-in idle: labelled password field, show toggle wired to it, enabled Sign in, no alert");
}

{
  const submitting = render(<SignInForm project={project} busy/>);
  assert.match(submit(submitting), /\sdisabled=""/);
  assert.match(submit(submitting), />Signing in…$/);
  assert.doesNotMatch(field(submitting), /disabled/, "the field stays usable while a code is checked");
  assert.doesNotMatch(submitting, /role="alert"/);
  console.log("PASS Sign-in submitting: Signing in… is disabled; the field is not");
}

{
  const message = "That code wasn't accepted. It may have been used or replaced by a newer one. Ask an admin for a new sign-in code.";
  const refused = render(<SignInForm project={project} problem={message}/>);
  assert.equal(refused.match(/role="alert"/g)?.length, 1);
  assert.match(refused, /<div data-slot="alert" role="alert"[^>]*><svg [^>]*lucide-lm-warning icon-bad.*?<\/svg><div data-slot="alert-description"[^>]*>That code wasn&#x27;t accepted\./);
  assert.match(tag(refused, /<div data-slot="alert"[^>]*>/), /role="alert"/);
  assert.match(refused, /data-slot="alert" role="alert" class="[^"]*text-destructive/, "the refusal uses the destructive alert");
  assert.doesNotMatch(submit(refused), /disabled/);
  assert.match(submit(refused), />Sign in$/);
  assert.ok(refused.indexOf('role="alert"') > refused.indexOf('name="code"') && refused.indexOf('role="alert"') < refused.indexOf('type="submit"'),
    "the alert sits between the field and Sign in, as before");
  console.log("PASS Sign-in error: one role=alert with the message between the field and an enabled Sign in");
}

{
  const projects: Project[] = [{ id: "w1", name: "Alpha" } as Project, { id: "w2", name: "Beta" } as Project];
  const success = render(<MemberApp session={{ mode: "member", principal: "user:riya@example.com", project: "w1" }} projects={projects} refresh={() => {}}/>);
  assert.match(success, /<h1>Factory<\/h1>/);
  assert.match(success, /Signed in as riya@example\.com/);
  assert.match(success, /aria-label="Member view"/);
  assert.doesNotMatch(success, /Enrollment code|role="alert"/);
  assert.match(success, /<button[^>]*>(<svg[^>]*>.*?<\/svg>)? Sign out<\/button>/);
  assert.doesNotMatch(tag(success, /<button[^>]*>(?=(<svg[^>]*>.*?<\/svg>)? Sign out)/), /disabled/);
  assert.doesNotMatch(success, /role="status"[^>]*>(<svg[^>]*>.*?<\/svg>)?Signing out/, "no spinner until Sign out is pressed");
  console.log("PASS Sign-in success: the member home replaces the form, with Sign out ready");

  // MemberApp opens the session's own workspace; one this browser can't list leaves it on the first.
  const elsewhere = render(<MemberApp session={{ mode: "member", principal: "user:riya@example.com", project: "w9" }} projects={projects} refresh={() => {}}/>);
  assert.match(elsewhere, /<div data-slot="alert" role="alert"[^>]*><svg [^>]*lucide-lm-person-alert.*?<\/svg><div data-slot="alert-description"[^>]*>You(&#x27;|')re signed in for another workspace\./);
  assert.doesNotMatch(elsewhere, /Enrollment code|aria-label="Member view"/);
  const signedOut = render(<MemberApp session={{ mode: "signed-out", reason: "Your sign-in expired." }} projects={projects} refresh={() => {}}/>);
  assert.match(signedOut, /<h1>Member sign-in<\/h1>/);
  assert.match(signedOut, /Your sign-in expired\. Use the enrollment code/);
  assert.match(field(signedOut), /type="password"/);
  console.log("PASS Signed in for another workspace is an alert; signed out shows the form with its reason");
}

{
  const pending = render(<Pending>Checking your membership…</Pending>);
  assert.match(pending, /^<p role="status"[^>]*><svg[^>]*aria-hidden="true"[^>]*>.*<\/svg>Checking your membership…<\/p>$/);
  assert.match(pending, /class="[^"]*animate-spin motion-reduce:animate-none/, "the spinner stops for reduced motion");
  assert.doesNotMatch(pending, /mantine-/);
  console.log("PASS Pending: a role=status line with an aria-hidden spinner and its text (sign-out, hosted membership check)");
}

{
  const settings = render(<MemberHome project="alpha" workspace="Alpha"/>);
  const group = tag(settings, /<div[^>]*role="radiogroup"[^>]*>/);
  assert.match(group, /aria-label="Member view"/);
  assert.match(group, /data-slot="toggle-group"/, "the board.css .memberHome layout hook");
  assert.match(settings, /<div class="memberHome"><div[^>]*role="radiogroup"/);
  assert.match(radio(settings, "Settings"), /aria-checked="true"/);
  assert.match(radio(settings, "Queue"), /aria-checked="false"/);
  assert.match(radio(settings, "Settings"), /type="button"/);
  assert.doesNotMatch(settings, /Loading the queue/);
  assert.equal(settings.match(/role="radio"/g)?.length, 2, "the same two options");
  const queue = render(<MemberHomeView project="alpha" workspace="Alpha" view="queue" onView={() => {}}/>);
  assert.match(radio(queue, "Settings"), /aria-checked="false"/);
  assert.match(radio(queue, "Queue"), /aria-checked="true"/);
  assert.match(queue, /Loading the queue/);
  assert.doesNotMatch(queue + settings, /mantine-SegmentedControl/);
  console.log("PASS Member home: Settings tab by default, Queue tab shows the queue; one option is always checked");
}
