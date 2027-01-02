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
Footer. The top border shows Repository Root, Git branch when present, Session name, and run
state, or the running Extension Command while no run or Manual Compaction is shown. The bottom
border shows mode key hints or a brief amber notice, with queue counts on the right.
_Avoid_: Status bar, chrome

**Key table**:
The effective mapping from keys to Action IDs or TUI command IDs in each context. It starts from
standard or Windows defaults and applies Keybindings File overrides, including rebinding or
unbinding Extension Shortcuts.
_Avoid_: Keymap, shortcuts, Keybindings File

**Session view**:
The area above the Prompt where the Full-screen TUI presents the Session: its Coding Tasks and
Steers, the model's replies, Tool Calls, Verification, each Agent Run's outcome, each Compaction,
and notices.
_Avoid_: Transcript, chat log, scrollback

**Prompt**:
The input under the Session view, where submit or follow-up starts a Coding Task while idle.
During a run, submit sends a Steer and follow-up queues a Follow-up.
_Avoid_: Input box, command line, system prompt

**Slash-command autocomplete**:
The candidate list shown directly above the Prompt when a single-line input starts with `/` and the
cursor is at its end, listing matching Slash Commands or an Extension Command's argument completions
while keeping the Prompt and Footer in place when the Frame has room.
_Avoid_: Command palette, dropdown, suggestion popup

**Footer**:
The area below the Prompt and the model rows of layout B. It holds the Session Usage row and
a conditional row for non-empty Extension Statuses.
_Avoid_: status bar

**Session Usage row**:
The last row inside the Frame, under the Prompt and the model rows of layout B. It shows cumulative
Session Usage, the latest Model Turn's cache hit rate, and Context Tokens. A known cost can show
whether all or some of the requests with a recorded cost were subscription-backed. The right side
identifies the selected model when authentication fails or its provider is blocked.
_Avoid_: usage line, status bar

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
The mode in which the person selects an item in the Queue strip to send now, edit, or delete.
The default key to enter it is Shift+Up.
_Avoid_: Queue mode, queue editor

**Session picker**:
The full-height list of the Repository Root's Sessions from which the person resumes one.
The default key to open it is Ctrl+R.
_Avoid_: Resume list, session browser

**Model selector**:
The full-height list, opened with Ctrl+L, from which the person selects the model for the next Agent Run.
It groups models by Model Provider, with each provider's Credential Status, and lists only Available
Models there until Tab shows them all. The Scoped Models come first in a group of their own, which
also keeps those that cannot be used now.
_Avoid_: Model picker, model menu, model dialog

**Thinking Level mode**:
The full-height list, opened with `Ctrl+T`, from which the person sets the Thinking Level for the
next Agent Run: default, then the levels the selected model declares.
_Avoid_: Effort picker, reasoning menu

**Scoped Models list**:
The full-height list opened with `Alt+L` to choose and order Scoped Models, set their Thinking
Levels and see why the cycle skips entries. It is read-only for a Repository Settings File,
`--models` or malformed Settings File entries.
_Avoid_: Scope editor, models screen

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

**Login dialog**:
The box through which `/login` and `/logout` ask the person, shown in the overlay over the bottom of
the Session view and queued with Approvals and Extension Dialogs in arrival order. It lists the
Model Providers, offers the available sign-in methods, asks before replacing a different kind of
Provider Login, and accepts a masked API key or a code from the sign-in URL. Esc or Ctrl+C
cancels the command. An Extension cannot open one.
_Avoid_: Login popup, sign-in modal, Extension Dialog

**Trust dialog**:
The box in the overlay that asks whether to trust the Repository Root, or shows and changes the
decision after `/trust`. It lists the Gated Resources found and comes before Approvals and Extension
Dialogs. Its cursor starts on "Do not trust". Esc leaves a question for the next start, and only
closes the dialog when nothing is being asked.
_Avoid_: Trust prompt, security popup

**Extension Status**:
A short, keyed text an Extension contributes to the Footer. All visible Extension Statuses
share one left-aligned row above the Session Usage row.
_Avoid_: Status bar

**Extension Widget**:
A block of up to ten lines an Extension keeps between the Session separator and the Queue strip
(or between the Session separator and the Prompt separator when the Queue strip is hidden). A
longer one shows its first nine lines and a `meta` line that counts the rest. Each line takes one
row, cut with an ellipsis where it is wider than the screen. A terminal too short to keep a Session
view row beside them drops the widgets, whole, before the Session view.
_Avoid_: Panel, header

**Extension Shortcut**:
A named command an Extension registers as `ext.<extension>.<name>` with a default key in the
Prompt context. The Keybindings File can rebind or unbind it, and built-in bindings win on
conflict.
_Avoid_: Hotkey, keybinding

**Quit**:
The person's own ending of the Full-screen TUI, made while no run is active, no Manual
Compaction is under way and no Virtual Model is picking a model by pressing an effective
`run.cancel` key twice. The first press asks for confirmation and gives the number of waiting
Follow-ups it discards. While an Extension Command runs, the first press cancels it, and the next
two quit if it has not stopped.
_Avoid_: Exit, close, abort, cancel

## Session view scrolling

The Full-screen TUI uses mouse reporting to scroll the Session view, including under the
Approval overlay. Page Up and Page Down also scroll the Session view. See the
[CLI copy instructions](../coding-agent/README.md#running-interactively) for selecting text.
