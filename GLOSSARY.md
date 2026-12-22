# TabDesk

Terminal workspace for agentic development sessions across local projects and their git worktrees.

## Language

**Project**:
A directory admitted into TabDesk's rail, together with its verified **Worktrees**.
_Avoid_: Workspace, repository folder

**Worktree**:
A linked git checkout belonging to a **Project**, exposed as a selectable root in **Project Files**.
_Avoid_: Branch folder, checkout copy

**Session**:
A running terminal instance tied to a **Project** or one of its **Worktrees**, either driven by an **Agent Runtime** or running a plain login shell.
_Avoid_: Tab, pane

**Agent Runtime**:
A locally installed agentic tool that can drive a **Session**, selected per **Project** or **Session**.
_Avoid_: CLI, agent backend, provider

**Launch Option**:
A named configuration parameter for an **Agent Runtime** (such as model, reasoning effort, or autonomy level), remembered per **Project** and **Agent Runtime** and applied when a new **Session** starts.
_Avoid_: Flag picker, CLI switch

**Usage Quota**:
An **Agent Runtime**'s live plan window utilization and credit balance for the focused **Session** or active **Project**, distinct from local historical usage statistics.
_Avoid_: Usage stats, token meter

**Portable Bundle**:
A `.tabdesk` archive carrying preferences, **Agent Runtime** selections, **Launch Option** overrides, instruction files, and **Agent Runtime** memory files between machines without project source code or **Session** transcripts.
_Avoid_: Sync snapshot, backup archive

**Project Files**:
TabDesk's built-in file tree and text editor panel for browsing and editing files belonging to a **Project**.
_Avoid_: File browser, code viewer

**Terminal File Link**:
A clickable reference to a local file or directory inside a **Session** terminal, either emitted as a hyperlink or recognized from terminal text and verified on disk.
_Avoid_: File URL, path match

**Text File Viewer**:
TabDesk's read-only overlay for a plain-text **Terminal File Link** that **Project Files** cannot open, typically one outside the **Project**.
_Avoid_: Output window, external editor

**Safe External Open**:
Opening a **Terminal File Link** that is a directory outside the **Project**, a binary file, or a rendered document (such as HTML or PDF) in the desktop's default application while refusing executable or launcher files.
_Avoid_: Raw shell open, direct exec
