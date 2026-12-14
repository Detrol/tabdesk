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
A running terminal instance tied to a **Project** or one of its **Worktrees**.
_Avoid_: Tab, pane

**Project Files**:
TabDesk's built-in file tree and text editor panel for browsing and editing files belonging to a **Project**.
_Avoid_: File browser, code viewer

**Terminal File Link**:
A clickable reference to a local file or directory inside a **Session** terminal, either emitted as a hyperlink or recognized from terminal text and verified on disk.
_Avoid_: File URL, path match

**Safe External Open**:
Opening a non-project, non-text, or directory **Terminal File Link** in the desktop's default application while refusing executable or launcher files.
_Avoid_: Raw shell open, direct exec
