# MACsimize6

A re-implementation of the original MACsimize script for Plasma 6.

Imitates the way macOS handles maximized and full-screened windows.

## Functionality

### Core Features:
* **Automatic Virtual Desktop Creation**: The script moves full-screened and/or (fully) maximized windows to a new virtual desktop.
* **Desktop Restoration**: When a window is restored to regular state (not full-screened and not fully maximized), the script returns it to a regular desktop and removes the temporary virtual desktop.
* **Return to the origin on close (optional)**: Closing a window on its dedicated desktop returns to the desktop it was maximized or full-screened from, instead of the nearest regular desktop. A window that opens maximized or full-screened returns to the desktop it was opened from. If that desktop is gone, a regular desktop is used. Off by default.
* **Dragging a maximized window**: Dragging a maximized window to another desktop is only evaluated once it is dropped. If it is maximized again on an empty regular desktop, that desktop becomes its dedicated desktop; on an occupied desktop it gets a new one.
* **Use desktops of other activities (optional)**: Virtual desktops are shared by all KDE activities, so the dedicated desktop of a window in one activity looks empty in the others. With this option such a desktop can be the dedicated desktop of one window in each activity, and the dedicated desktops of every activity form a row without gaps. A maximized or full-screened window takes the first free desktop of its row. If there is none before it, it gets the place next to the current desktop, and the dedicated windows that follow in the same activity move on by one desktop. They move back when a desktop is given up. A desktop is never inserted in the middle, and it is only removed once no window has it. Windows of other activities are never moved, regular windows do not stay on a desktop that is dedicated in another activity, and the first desktop is never taken. Off by default.
* **Remove an empty drag source (optional)**: Dragging the last window off a regular desktop can remove that desktop. A minimized window or a pending move to that desktop keeps it alive. Off by default.
* **Manual Desktop Removal**: Removing a dedicated desktop manually restores its window to normal size, exits fullscreen, and moves it to a regular desktop so other dedicated desktops stay exclusive.

* **Regular Desktop Support**: New non-maximized windows opened while on a full-screen application's desktop are automatically moved to and opened on a regular desktop.
* **Dialog & Toolbar Support**: Related windows (dialogs, toolbars, etc.) are automatically moved to the same desktop as their parent window.
* **Context Menu Safety**: Popup menus and context menus (e.g., Dolphin's right-click menu) stay on their current desktop to prevent KWin crashes.
* **Skip List Support**: Applications in the skip list are exempt from all rules and can open freely on any desktop.
* **Single screen only (optional)**: With "Only enable on single-monitor systems", windows have dedicated desktops only while a single screen is in use. As soon as a second screen is in use, maximized and full-screened windows go back to a regular desktop and stay maximized. Once a single screen is left again, they get their dedicated desktops back. The active window stays in view and keeps the focus both times.

### Behavior Logic:
1. When a window is maximized, a new virtual desktop is created after the current one, and the window is moved to it
2. The new virtual desktop displays only that maximized window and its related dialogs/toolbars
3. When a window is un-maximized, its virtual desktop is deleted and the window returns to a regular desktop
4. When on a full-screen app, opening a new non-maximized app forces it to open on a regular desktop and switches to that desktop

### Preview:
![Macsimize6](https://github.com/Ubiquitine/MACsimize6/assets/3274951/354014b3-5ea0-49ff-b2a2-5aab27471845)
