# Terminal UI

The Terminal UI context describes how a person observes and controls a Session and its Agent Runs
inside a terminal.

## Language

**Full-screen TUI**:
A terminal interface that owns and redraws the terminal screen while presenting the Session and
accepting user decisions.
_Avoid_: CLI output, command prompt, terminal framework

**Frame**:
The border around the whole Full-screen TUI, enclosing the Session view, Queue strip, Prompt, and
Session Usage row. Its top border shows the Session and the run state, and its bottom border shows
the key hints of the current mode, or a refusal or confirmation in their place until the next key.
_Avoid_: Status bar, footer, chrome

**Key table**:
The data in `tui` that maps the keys of each context to a binding, an Action id or a TUI command
id, with a standard set and a Windows set. The hints show each binding's first key.
_Avoid_: Keymap, shortcuts, key bindings file

**Session view**:
The area above the Prompt where the Full-screen TUI presents the Session: its Coding Tasks and
Steers, the model's replies, Tool Calls, Verification, each Agent Run's outcome, each Compaction,
and notices.
_Avoid_: Transcript, chat log, scrollback

**Prompt**:
The input under the Session view. With no run active, Enter or the Follow-up key runs its text as a
Coding Task; during a run, Enter sends it as a Steer and the Follow-up key queues it as a Follow-up.
Lines start with Shift+Enter or Ctrl+J.
_Avoid_: Input box, command line, system prompt

**Slash-command autocomplete**:
The candidate list shown directly above the Prompt when a single-line input starts with `/` and the
cursor is at its end, listing matching Slash Commands or an Extension Command's argument completions
without shifting the Prompt or Session Usage row.
_Avoid_: Command palette, dropdown, suggestion popup

**Session Usage row**:
The row directly under the Prompt showing the Session Usage of `coding-agent` (defined in
`packages/coding-agent/CONTEXT.md`) as `↑ ↓ R W $`, then the Context Tokens against the Context
Window, narrowed on narrow terminals. It is not the
dedicated footer row yet: Group 3 `#17` owns whether it grows into one that also carries Extension
Statuses.
_Avoid_: Usage footer row, usage line, status bar

**Queue strip**:
The rows above the Prompt showing each waiting Steer and Follow-up with its badge, and why
Follow-ups wait.
_Avoid_: Queue bar, pending list

**Session separator**:
The horizontal rule directly below the Session view, separating it from any Extension Widgets, the
Queue strip, or the Prompt.
_Avoid_: Top divider, transcript border

**Prompt separator**:
The horizontal rule directly above the Prompt when the Queue strip or any Extension Widget is
shown. It is omitted when neither is active, leaving only the Session separator above the Prompt.
_Avoid_: Queue separator, bottom divider

**Queue selection mode**:
The mode, entered with Shift+Up, in which the person selects an item in the Queue strip to send
now, edit or delete.
_Avoid_: Queue mode, queue editor

**Session picker**:
The full-height list of the Repository Root's Sessions, opened with Ctrl+R, from which the person
resumes one.
_Avoid_: Resume list, session browser

**Approval overlay**:
The box drawn over the bottom of the Session view while an Approval is pending. It shows the tool
and its mutation summary; the person allows with `y`, or denies with `n` and then types an optional
reason and presses Enter. `y` and `n` count only after the keyboard has been quiet for a moment,
and `y` only while the summary is in view. The Session view underneath keeps its content and scroll
position.
_Avoid_: Approval dialog, popup, modal, confirmation prompt

**Extension Dialog**:
A question an Extension asks the person, shown in the overlay over the bottom of the Session view,
one at a time and queued with Approvals in arrival order. It closes without an answer on Esc,
timeout, aborted signal, cancellation of the run, Extension Reload, `session_shutdown`, or a
Session switch.
_Avoid_: Popup, modal, custom component

**Extension Status**:
A short keyed text an Extension keeps on the right side of the bottom border alongside the queue
counts (or in the dedicated footer row that Group 3 `#17` may build from the Session Usage row),
dropped first on a narrow terminal.
_Avoid_: Status bar, footer

**Extension Widget**:
A block of up to ten lines an Extension keeps between the Session separator and the Queue strip
(or between the Session separator and the Prompt separator when the Queue strip is hidden). A
longer one shows its first nine lines and a `meta` line that counts the rest. Each line takes one
row, cut with an ellipsis where it is wider than the screen. A terminal too short to keep a Session
view row beside them drops the widgets, whole, before the Session view.
_Avoid_: Panel, header

**Extension Shortcut**:
A key an Extension binds to one of its commands, as `ext.<extension>.<name>`, in the Prompt context
only. A built-in binding, a bare letter and a plain Up or Down arrow always keep their keys; the
shortcut that loses is reported to the Coding Agent as a conflict and never fires.
_Avoid_: Hotkey, keybinding

**Quit**:
The person's own ending of the Full-screen TUI, made while no run is active and no Manual
Compaction is under way by pressing the cancel key twice: Esc or Ctrl+C at the Prompt, Ctrl+C in a
mode. The first press asks for confirmation and gives the number of waiting Follow-ups it discards.
A signal is not a Quit.
_Avoid_: Exit, close, abort, cancel

## Session view scrolling

The Full-screen TUI uses mouse reporting to scroll the Session view, including under the
Approval overlay. Page Up and Page Down also scroll the Session view. See the
[CLI copy instructions](../coding-agent/README.md#running-interactively) for selecting text.
