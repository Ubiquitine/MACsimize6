//
// Configuration
//
// KWin does not reload a script when its settings change, and it does not
// tell the script either. The settings are therefore read again whenever
// KWin has read its own configuration anew, and KWin is asked to do that
// when a window of System Settings closes, because the settings dialog only
// writes the configuration file.
//

let handleFullscreen;
let handleMaximized;
let closeEmptyAfterDrag;
let returnToOriginOnClose;
let moveToLast;
let enableIfOnlyOne;
let enablePanelVisibility;
let exclusiveDesktops;
let useAbsoluteEnds;
let smoothAnimationTime;
let debugMode;
let alwaysSkippedWindows;

function loadConfig()
{
    handleFullscreen      = readConfig("handleFullscreen", true);
    handleMaximized       = readConfig("handleMaximized", true);
    closeEmptyAfterDrag   = readConfig("closeEmptyAfterDrag", false);
    returnToOriginOnClose = readConfig("returnToOriginOnClose", false);
    moveToLast            = readConfig("moveToLast", false);
    enableIfOnlyOne       = readConfig("enableIfOnlyOne", false);
    enablePanelVisibility = readConfig("enablePanelVisibility", false);
    exclusiveDesktops     = readConfig("exclusiveDesktops", true);
    useAbsoluteEnds       = readConfig("useAbsoluteEnds", false);
    smoothAnimationTime   = readConfig("smoothAnimationTime", 700);
    debugMode             = readConfig("debugMode", false);

    const configSkippedWindows =
        readConfig(
            "SkipWindows",
            "lattedock, latte-dock, org.kde.spectacle, spectacle, org.kde.yakuake"
        )
        .toString()
        .toLowerCase()
        .replace(/\r?\n/g, ",")
        .split(/\s*,\s*/)
        .filter(s => s.length > 0);

    alwaysSkippedWindows = systemSkippedWindows.concat(configSkippedWindows);
}


//
// Globals
//

let lastPanelMode = "";
let panelVisibilityLock = 0;

//
// Constants
//

const MAXIMIZED = 3;

//
// Logging
//

function log(message)
{
    if (debugMode)
        print("MACsimize6: " + message);
}

function logWindow(window, message)
{
    if (!window)
        return;

    log("[" + window.internalId + "] " + message);
}

//
// Global state
//

const savedData = new Map();
const pendingDesktopRemovals = new Set();

// A QTimer referenced only by a local variable can be garbage-collected
// before it fires, so pending timers are kept here until their callback ran.
// They are keyed by id so the timeout handler does not have to capture the
// timer itself, which would keep it alive forever through its own connection.
const pendingTimers = new Map();
let nextTimerId = 0;

//
// Windows to ignore
//

const systemSkippedWindows = [
    "kwin",
    "kwin_wayland",
    "ksmserver-logout-greeter",
    "ksmserver",
    "kscreenlocker_greet",
    "ksplash",
    "ksplashqml",
    "plasmashell",
    "org.kde.plasmashell",
    "krunner"
];

loadConfig();

//
// Window state
//

function getState(window)
{
    const id = window.internalId;

    if (!savedData.has(id))
    {
        savedData.set(id, {

            tracked: false,

            maximizedMode: 0,

            resourceClass: "",

            dedicatedDesktop: null,

            // The desktop shown when the window got its dedicated desktop,
            // and the window that desktop was dedicated to.
            originDesktopId: null,
            originWindowId: null,

            moveGeneration: 0,
            moveDestinationId: null,
            drag: null,
            dropDesktopId: null,

            transitioning: false,

            needsEvaluation: false
        });
    }

    return savedData.get(id);
}

function findState(window)
{
    if (!window)
        return null;

    return savedData.get(window.internalId) || null;
}

function purgeState(window)
{
    savedData.delete(window.internalId);
}

function isTracked(window)
{
    return getState(window).tracked;
}

function isManaged(window)
{
    const state = findState(window);

    return state !== null && state.dedicatedDesktop !== null;
}

function beginDesktopTransition(state)
{
    if (state.transitioning)
    {
        state.needsEvaluation = true;
        return false;
    }

    state.transitioning = true;
    return true;
}

function finishDesktopTransition(window, state)
{
    if (findState(window) !== state)
        return;

    state.transitioning = false;

    if (!state.needsEvaluation)
        return;

    state.needsEvaluation = false;
    evaluateWindow(window);
}

function setTracked(window, tracked)
{
    getState(window).tracked = tracked;
}

function setMaximizedMode(window, mode)
{
    getState(window).maximizedMode = mode;
}

function isWindowMaximized(window)
{
    if (typeof window.maximizeMode === "number")
        return window.maximizeMode === MAXIMIZED;

    if (window.fullScreen)
        return false;

    const area = workspace.clientArea(KWin.MaximizeArea, window);

    return window.width + 1 >= area.width &&
           window.height + 1 >= area.height;
}
//
// Helpers
//

function getWindowClass(window)
{
    if (!window || !window.resourceClass)
        return "";

    return window.resourceClass.toString().toLowerCase();
}

function getUnmanagedDesktopNumber()
{
    if (!useAbsoluteEnds)
    {
        for (let i = workspace.currentDesktop.x11DesktopNumber - 2; i >= 0; i--)
        {
            if (!isManagedDesktop(workspace.desktops[i]))
                return i;
        }
    }

    const index = workspace.desktops.findIndex(desktop => !isManagedDesktop(desktop));

    if (index >= 0)
        return index;

    workspace.createDesktop(0, "");
    if (isManagedDesktop(workspace.desktops[0]))
        throw new Error("Cannot create an unmanaged desktop");

    return 0;
}

function getNextDesktopNumber()
{
    if (moveToLast)
    {
        if (!useAbsoluteEnds)
        {
            // Try to find the end of the current block of managed desktops
            for (let i = workspace.currentDesktop.x11DesktopNumber; i < workspace.desktops.length; ++i)
            {
                if (!isManagedDesktop(workspace.desktops[i]))
                    return i;
            }
        }

        return workspace.desktops.length;
    }
    else
    {
        // The X11 Desktop Number is 1-indexed, the return value
        // is 0-indexed, so one is already added.
        return workspace.currentDesktop.x11DesktopNumber;
    }
}

//
// Window filtering
//

function shouldSkip(window)
{
    // Windows without a taskbar entry (layer-shell popups such as fuzzel, recording overlays such as
    // Handy's, OSDs) are not app windows: KWin reports some as normal windows, and moving them to
    // another desktop switches the screen away from the app they serve.
    if (!window ||
        window.skipTaskbar ||
        window.appletPopup ||
        window.comboBox ||
        window.criticalNotification ||
        window.desktopWindow ||
        window.dialog ||
        window.dndIcon ||
        window.dock ||
        window.dropdownMenu ||
        window.hidden ||
        window.inputMethod ||
        window.menu ||
        window.notification ||
        window.onScreenDisplay ||
        window.popupMenu ||
        window.popupWindow ||
        window.specialWindow ||
        window.splash ||
        window.toolbar ||
        window.tooltip ||
        window.utility )
    {
        log("Skipped special window");
        return true;
    }

    const windowClass = getWindowClass(window);

    if (!windowClass)
    {
        log("Skipped window with empty class");
        return true;
    }

    if (alwaysSkippedWindows.includes(windowClass))
    {
        log("Skipped " + windowClass);
        return true;
    }

    return false;
}

function delayedCall(delay, fn)
{
    if (delay)
    {
        const timer = new QTimer();
        const timerId = ++nextTimerId;
        pendingTimers.set(timerId, timer);
        timer.interval = delay;
        timer.singleShot = true;
        timer.timeout.connect(function() {

            pendingTimers.delete(timerId);
            fn();

        });
        timer.start();
    }
    else
    {
        fn();
    }
}

//
// Desktop management
//

function isManagedDesktop(desktop)
{
    if (!desktop)
        return false;

    if (pendingDesktopRemovals.has(desktop.id))
        return true;

    for (const state of savedData.values())
    {
        if (!state.dedicatedDesktop)
            continue;

        if (state.dedicatedDesktop.id === desktop.id)
            return true;
    }

    return false;
}

function createManagedDesktop(window)
{
    const index = getNextDesktopNumber();
    const existingIds = new Set(workspace.desktops.map(desktop => desktop.id));

    workspace.createDesktop(index, window.caption.toString());

    // KWin silently refuses to create a desktop once its limit is reached.
    const isNew = desktop => desktop && !existingIds.has(desktop.id);

    if (isNew(workspace.desktops[index]))
        return workspace.desktops[index];

    return workspace.desktops.find(isNew) || null;
}

function removeManagedDesktop(desktop)
{
    if (!desktop)
        return;

    workspace.removeDesktop(desktop);
}

function moveToDesktop(window, newDesktop, oldDesktop) {
    const windowId = window.internalId;
    const state = getState(window);
    const generation = ++state.moveGeneration;
    const newDesktopId = newDesktop.id;
    state.moveDestinationId = newDesktopId;
    const oldDesktopId = oldDesktop ? oldDesktop.id : null;

    if (oldDesktopId)
        pendingDesktopRemovals.add(oldDesktopId);

    // Changing panel visibility interrupts the maximize
    // animation, but the un-maximize animation is fine.
    if (!oldDesktop)
        ++panelVisibilityLock;

    if (smoothAnimationTime)
        window.onAllDesktops = true;

    workspace.currentDesktop = newDesktop;

    delayedCall(smoothAnimationTime, function() {

        if (state.moveGeneration === generation)
        {
            // Desktop QObjects may have been destroyed during the animation.
            let destination = workspace.desktops.find(desktop => desktop.id === newDesktopId);

            if (savedData.get(windowId) === state)
            {
                if (!destination)
                {
                    // The retired source must not be selected as the replacement.
                    const source = workspace.desktops.find(desktop => desktop.id === oldDesktopId);
                    if (source)
                        removeManagedDesktop(source);

                    destination = workspace.desktops[getUnmanagedDesktopNumber()];
                }

                window.onAllDesktops = false;
                window.desktops = [destination];
                if (state.moveGeneration === generation)
                    state.moveDestinationId = null;
            }
        }

        if (!oldDesktop)
            --panelVisibilityLock;

        if (enablePanelVisibility)
            updatePanelVisibility();

        const source = workspace.desktops.find(desktop => desktop.id === oldDesktopId);

        if (source)
            removeManagedDesktop(source);

        pendingDesktopRemovals.delete(oldDesktopId);

    });
}

function moveToNewDesktop(window)
{
    if (enableIfOnlyOne &&
        workspace.screens.length > 1)
    {
        logWindow(window, "Skipping because multiple monitors are connected.");
        return;
    }

    const state = getState(window);

    if (state.dedicatedDesktop)
    {
        logWindow(window, "Already on a dedicated desktop.");
        return;
    }

    if (!beginDesktopTransition(state))
        return;

    logWindow(window, "Creating dedicated desktop.");

    try
    {
        const dropDesktop = adoptableDropDesktop(window, state);

        if (dropDesktop)
        {
            logWindow(window, "Adopting the drop target as dedicated desktop.");

            state.resourceClass = getWindowClass(window);
            state.dedicatedDesktop = dropDesktop;
            setOrigin(state, null);
            updateDedicatedDesktopName(window);

            if (enablePanelVisibility)
                updatePanelVisibility();

            return;
        }

        state.resourceClass = getWindowClass(window);

        const desktop = createManagedDesktop(window);

        if (!desktop)
        {
            logWindow(window, "Could not create a dedicated desktop.");
            return;
        }

        state.dedicatedDesktop = desktop;
        setOrigin(state, originAt(workspace.currentDesktop));

        moveToDesktop(window, desktop);
    }
    finally
    {
        finishDesktopTransition(window, state);
    }
}

function restoreDesktop(window)
{
    const state = getState(window);

    if (!state.dedicatedDesktop)
    {
        logWindow(window, "Window is not managed.");
        return;
    }

    if (!beginDesktopTransition(state))
        return;

    const currentDesktop = state.dedicatedDesktop;

    logWindow(window, "Restoring to unmanaged desktop.");

    try
    {
        const desktop = workspace.desktops[getUnmanagedDesktopNumber()];

        //
        // Clear our state first so recursive events
        // don't think we're still managed.
        //
        state.dedicatedDesktop = null;

        moveToDesktop(window, desktop, currentDesktop);
    }
    finally
    {
        finishDesktopTransition(window, state);
    }
}

function cleanupClosedWindow(window)
{
    const state = findState(window);

    if (!state)
        return;

    const desktop = state.dedicatedDesktop;
    const wasCurrent = desktop && workspace.currentDesktop === desktop;

    // The window is already being destroyed, so do not assign any of its
    // properties. Only return the workspace to the desktop the window came
    // from, or another valid one, and remove the dedicated desktop that
    // belonged to this window.
    state.dedicatedDesktop = null;
    state.needsEvaluation = false;

    if (desktop)
    {
        removeManagedDesktop(desktop);

        if (wasCurrent)
        {
            const origin = returnToOriginOnClose ? findOrigin(state) : null;

            workspace.currentDesktop = origin || workspace.desktops[getUnmanagedDesktopNumber()];
        }
    }

    purgeState(window);
}

// Where a window that gets a dedicated desktop comes from: the desktop, and
// the window that desktop is dedicated to, because that window may be on
// another desktop by the time this one is closed.
function originAt(desktop)
{
    let windowId = null;

    for (const [id, state] of savedData)
    {
        if (state.dedicatedDesktop && state.dedicatedDesktop.id === desktop.id)
            windowId = id;
    }

    return { desktopId: desktop.id, windowId };
}

function setOrigin(state, origin)
{
    state.originDesktopId = origin ? origin.desktopId : null;
    state.originWindowId = origin ? origin.windowId : null;
}

// The desktop to return to when the window is closed, or null if it is gone
// or about to be removed.
function findOrigin(state)
{
    if (state.originWindowId !== null)
    {
        const owner = savedData.get(state.originWindowId);

        return owner ? owner.dedicatedDesktop : null;
    }

    return workspace.desktops.find(d =>
        d.id === state.originDesktopId && !pendingDesktopRemovals.has(d.id)) || null;
}

function updateDedicatedDesktopName(window)
{
    const state = getState(window);

    if (!state.dedicatedDesktop)
        return;

    state.dedicatedDesktop.name = window.caption.toString();
}

//
// Returns true if the current desktop already
// belongs to a managed window of the same class.
//
function sameClassDesktop(window)
{
    const windowClass = getWindowClass(window);
    const currentDesktop = workspace.currentDesktop;

    for (const state of savedData.values())
    {
        if (!state.dedicatedDesktop)
            continue;

        if (state.resourceClass !== windowClass)
            continue;

        if (state.dedicatedDesktop.id === currentDesktop.id)
            return true;
    }

    return false;
}

function moveTransientToParentDesktop(window)
{
    if (!window || !window.transientFor)
        return false;

    const parent = window.transientFor;

    if (!parent || !isManaged(parent))
        return false;

    logWindow(window, "Moving transient window to parent's desktop.");

    window.desktops = parent.desktops;
    return true;
}

//
// Window evaluation
//

function hasIncomingWindow(desktop)
{
    for (const state of savedData.values())
        if (state.moveDestinationId === desktop.id)
            return true;
    return false;
}

function isOnDesktop(window, desktopId)
{
    return window.desktops.some(desktop => desktop.id === desktopId);
}

// Minimized windows count: a desktop holding one is not vacant.
function isDesktopVacant(id, except)
{
    return !workspace.windowList().some(w =>
        (!except || w.internalId !== except.internalId) &&
        !w.desktopWindow &&
        !w.dock &&
        isOnDesktop(w, id));
}

function removeVacatedDesktop(id)
{
    const desktop = workspace.desktops.find(d => d.id === id);

    if (!desktop ||
        workspace.desktops.length < 2 ||
        workspace.currentDesktop.id === id ||
        isManagedDesktop(desktop) ||
        hasIncomingWindow(desktop))
    {
        return;
    }

    if (isDesktopVacant(id))
        workspace.removeDesktop(desktop);
}

//
// Returns the desktop a maximized window was just dropped on if that
// desktop can become the window's dedicated desktop, otherwise null.
//
function adoptableDropDesktop(window, state)
{
    if (state.dropDesktopId === null || window.desktops.length !== 1)
        return null;

    const desktop = window.desktops[0];

    if (desktop.id !== state.dropDesktopId ||
        isManagedDesktop(desktop) ||
        hasIncomingWindow(desktop))
    {
        return null;
    }

    return isDesktopVacant(desktop.id, window) ? desktop : null;
}

function watchDrag(window, state)
{
    window.interactiveMoveResizeStarted.connect(function() {
        if ((handleMaximized || closeEmptyAfterDrag) &&
            window.move && window.desktops.length === 1)
        {
            state.drag = {
                from: window.desktops[0].id,
                maximized: state.maximizedMode === MAXIMIZED
            };
        }
    });

    window.interactiveMoveResizeFinished.connect(function() {
        const drag = state.drag;
        if (!drag) return;
        const id = window.internalId;
        // KWin may send the final maximize signal on either side of drag-end.
        delayedCall(1, function() {
            if (savedData.get(id) !== state || state.drag !== drag) return;
            state.drag = null;
            const to = window.desktops.length === 1 ? window.desktops[0].id : null;
            const moved = to !== null && to !== drag.from;

            // A window that was maximized when the drag started may take
            // over an empty drop target as its dedicated desktop.
            state.dropDesktopId = moved && drag.maximized ? to : null;

            if (moved)
            {
                const ownedSource = state.dedicatedDesktop && state.dedicatedDesktop.id === drag.from;
                if (ownedSource)
                    state.dedicatedDesktop = null;
                if (ownedSource || closeEmptyAfterDrag)
                    removeVacatedDesktop(drag.from);
            }

            evaluateWindow(window);

            // The drop target only matters for this evaluation.
            state.dropDesktopId = null;
        });
    });
}

function evaluateWindow(window)
{
    const state = getState(window);

    if (state.drag)
        return;

    if (state.transitioning)
    {
        state.needsEvaluation = true;
        return;
    }

    //
    // Minimized windows are always restored to an unmanaged desktop.
    //
    if (window.minimized)
    {
        if (isManaged(window))
            restoreDesktop(window);

        return;
    }

    //
    // Fullscreen has highest priority.
    //
    if (handleFullscreen && window.fullScreen)
    {
        moveToNewDesktop(window);
        return;
    }

    //
    // Maximized windows should live on dedicated desktops.
    //
    if (handleMaximized &&
        state.maximizedMode === MAXIMIZED)
    {
        moveToNewDesktop(window);
        return;
    }

    //
    // Otherwise restore the window.
    //
    if (isManaged(window))
    {
        restoreDesktop(window);
        workspace.raiseWindow(window);
    }

}

//
// State change handlers
//

function maximizedStateChanged(window, mode)
{
    setMaximizedMode(window, mode);

    logWindow(window, "Maximized mode: " + mode);

    evaluateWindow(window);
}

function fullScreenChanged(window)
{
    logWindow(window,
        "Fullscreen: " + window.fullScreen);

    evaluateWindow(window);
}

function minimizedStateChanged(window)
{
    logWindow(window,
        "Minimized: " + window.minimized);

    evaluateWindow(window);
}

function windowCaptionChanged(window)
{
    updateDedicatedDesktopName(window);
}

//
// Window signal installation
//

function installWindowHandlers(window)
{
    if (!window)
        return;

    if (!window.normalWindow)
        return;

    if (window.skipTaskbar)
        return;

    if (window.splash)
        return;

    if (!window.fullScreenable &&
        !window.maximizable)
    {
        return;
    }

    if (isTracked(window))
    {
        logWindow(window, "Already tracked.");
        return;
    }

    logWindow(window, "Installing handlers.");

    setTracked(window, true);

    // The handlers are installed whatever the settings are and look at them
    // when they run, because the settings can change later.
    if (window.interactiveMoveResizeStarted)
        watchDrag(window, getState(window));

    //
    // Maximization
    //
    if (window.maximizable)
    {
        window.maximizedAboutToChange.connect(function(mode) {

            if (!handleMaximized)
                return;

            logWindow(window,
                "maximizedAboutToChange(" + mode + ")");

            maximizedStateChanged(window, mode);

        });
    }

    window.minimizedChanged.connect(function() {

        minimizedStateChanged(window);

    });

    //
    // Fullscreen
    //
    if (window.fullScreenable)
    {
        window.fullScreenChanged.connect(function() {

            if (handleFullscreen)
                fullScreenChanged(window);

        });
    }

    //
    // Caption changes
    //
    window.captionChanged.connect(function() {

        windowCaptionChanged(window);

    });

    //
    // Window closed
    //
    window.closed.connect(function() {

        logWindow(window, "Closed.");

        cleanupClosedWindow(window);

    });
}

//
// Panel visibility
//

function updatePanelVisibility()
{
    if (panelVisibilityLock)
        return;

    setPanelVisibility(
        isManagedDesktop(workspace.currentDesktop)
            ? "dodgewindows"
            : "none");
}

function setPanelVisibility(panelVisibility)
{
    if (panelVisibility === lastPanelMode)
        return;

    lastPanelMode = panelVisibility;

    const script = `
        for (let id of panelIds) {
            let p = panelById(id);
            p.hiding = "${panelVisibility}";
        }
    `;

    callDBus(
        "org.kde.plasmashell",
        "/PlasmaShell",
        "org.kde.PlasmaShell",
        "evaluateScript",
        script
    );
}

//
// Changed settings
//

// The settings that decide which windows have a dedicated desktop.
function dedicationSettings()
{
    return [handleFullscreen, handleMaximized, enableIfOnlyOne].join();
}

// The applications that show the settings dialog.
const settingsWindowClasses = ["systemsettings", "org.kde.systemsettings", "kcmshell6"];

function settingsWindowClosed(window)
{
    if (!settingsWindowClasses.includes(getWindowClass(window)))
        return;

    // This makes KWin read its configuration file again and load scripts
    // that were enabled in the meantime. Scripts that run are left alone.
    callDBus("org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting", "start", reloadConfig);
}

function reloadConfig()
{
    const dedication = dedicationSettings();
    const panels = enablePanelVisibility;

    loadConfig();
    log("Settings read again.");

    // Without the setting the panels are left alone, so show them once more.
    if (enablePanelVisibility && !panels)
        updatePanelVisibility();
    else if (panels && !enablePanelVisibility && lastPanelMode === "dodgewindows")
        setPanelVisibility("none");

    if (dedication === dedicationSettings())
        return;

    // Windows get or lose their dedicated desktop according to the new
    // settings. What was not handled before is looked at afresh.
    for (const window of workspace.windowList())
    {
        const state = findState(window);

        if (!state || !state.tracked)
            continue;

        state.maximizedMode = handleMaximized && isWindowMaximized(window) ? MAXIMIZED : 0;
        evaluateWindow(window);
    }
}

//
// Main installation
//

function install()
{
    log("Installing workspace handlers.");

    let currentDesktopId = workspace.currentDesktop.id;

    // Removing a dedicated desktop restores its window on an unmanaged desktop.
    workspace.desktopsChanged.connect(function() {

        const previousDesktopId = currentDesktopId;

        for (const [windowId, state] of [...savedData])
        {
            if (!state.dedicatedDesktop ||
                workspace.desktops.some(desktop => desktop.id === state.dedicatedDesktop.id))
                continue;

            const wasCurrent = state.dedicatedDesktop.id === previousDesktopId;
            state.dedicatedDesktop = null;
            state.maximizedMode = 0;
            ++state.moveGeneration;
            state.moveDestinationId = null;

            const window = workspace.windowList().find(window => window.internalId === windowId);

            if (window)
            {
                // Wayland may still report fullscreen while restore signals arrive.
                state.transitioning = true;
                try
                {
                    const desktop = workspace.desktops[getUnmanagedDesktopNumber()];
                    window.onAllDesktops = false;
                    window.desktops = [desktop];
                    if (wasCurrent)
                        workspace.currentDesktop = desktop;
                    window.fullScreen = false;
                    window.setMaximize(false, false);
                }
                finally
                {
                    state.transitioning = false;
                    state.needsEvaluation = false;
                }
            }

            if (enablePanelVisibility)
                updatePanelVisibility();
        }

        // Nested desktop creation must still see the original active owner.
        currentDesktopId = workspace.currentDesktop.id;

    });

    //
    // Existing windows
    //
    for (const window of workspace.windowList())
    {
        if (shouldSkip(window))
            continue;

        installWindowHandlers(window);
    }

    //
    // Activated windows
    //
    workspace.windowActivated.connect(function(window) {

        if (shouldSkip(window))
            return;

        installWindowHandlers(window);

    });

    //
    // New windows
    //
    workspace.windowAdded.connect(function(window) {

        // Handle transient dialogs, toolbars, and other special windows
        // before filtering them out of normal window tracking.
        if (moveTransientToParentDesktop(window))
            return;

        if (shouldSkip(window))
            return;

        installWindowHandlers(window);

        // The desktop the window is opened from, before it may be moved off it.
        const openedFrom = originAt(workspace.currentDesktop);

        //
        // Move unrelated windows from the
        // dedicated desktop to an unmanaged desktop.
        //
        if (isManagedDesktop(workspace.currentDesktop) &&
            !sameClassDesktop(window) &&
            exclusiveDesktops)
        {
            logWindow(window,
                "Moving unrelated window to unmanaged desktop.");

            const newDesktop = workspace.desktops[getUnmanagedDesktopNumber()];
            window.desktops = [newDesktop];

            workspace.currentDesktop = newDesktop;
        }

        // installWindowHandlers can reject windows that should not be
        // tracked. Do not allocate state for them because they have no
        // closed handler to purge it.
        const state = findState(window);

        if (!state || !state.tracked)
            return;

        //
        // Initialize maximize state for windows that
        // are already maximized when created.
        //
        if (handleMaximized && isWindowMaximized(window))
        {
            setMaximizedMode(window, MAXIMIZED);
        }
        else
        {
            setMaximizedMode(window, 0);
        }

        //
        // Newly-created fullscreen windows don't emit
        // fullScreenChanged either, so simply evaluate.
        //
        evaluateWindow(window);

        // A window that opens maximized or fullscreen came from the desktop
        // it was opened from, not from the one it was moved to above.
        if (state.dedicatedDesktop && state.originDesktopId !== null)
            setOrigin(state, openedFrom);

    });

    workspace.currentDesktopChanged.connect(function() {

        // Keep the removed desktop's id until desktopsChanged handles its owner.
        if (workspace.desktops.some(desktop => desktop.id === currentDesktopId))
            currentDesktopId = workspace.currentDesktop.id;

        if (enablePanelVisibility)
            updatePanelVisibility();

    });

    // Changed settings: KWin has read its configuration again, or the
    // settings dialog may just have been closed.
    if (typeof options !== "undefined" && options.configChanged)
        options.configChanged.connect(reloadConfig);

    if (workspace.windowRemoved)
        workspace.windowRemoved.connect(settingsWindowClosed);

    log("Workspace handlers installed.");
}

log("Initializing...");

install();
