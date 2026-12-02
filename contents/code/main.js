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
let reuseOtherActivityDesktops;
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


//
// Globals
//

let lastPanelMode = "";
let panelVisibilityLock = 0;

// The number of screens the script goes by. See "Screens".
let settledScreenCount = workspace.screens.length;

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

// The window that is being closed. It is still listed, but it occupies no
// desktop anymore.
let closingWindowId = null;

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

function loadConfig()
{
    handleFullscreen      = readConfig("handleFullscreen", true);
    handleMaximized       = readConfig("handleMaximized", true);
    reuseOtherActivityDesktops = readConfig("reuseOtherActivityDesktops", false);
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

// The regular desktop before the given desktop, which is the one shown unless
// stated otherwise.
function getUnmanagedDesktopNumber(from = workspace.currentDesktop)
{
    if (!useAbsoluteEnds)
    {
        for (let i = from.x11DesktopNumber - 2; i >= 0; i--)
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
// Activities
//
// Virtual desktops exist in every activity, but a window only shows in the
// activities it is on. With reuseOtherActivityDesktops, a dedicated desktop
// can therefore be the dedicated desktop of one window in each activity.
// Without it, all windows count as sharing an activity.
//

// An empty list means all activities.
function getActivities(window)
{
    return Array.from(window.activities || []);
}

function getCurrentActivities()
{
    return workspace.currentActivity ? [workspace.currentActivity] : [];
}

function shareActivity(a, b)
{
    return !reuseOtherActivityDesktops ||
           a.length === 0 ||
           b.length === 0 ||
           a.some(activity => b.includes(activity));
}

function sameActivities(a, b)
{
    return a.length === b.length && a.every(activity => b.includes(activity));
}

function isOnCurrentActivity(window)
{
    return shareActivity(getActivities(window), getCurrentActivities());
}

function findWindow(id)
{
    return workspace.windowList().find(window => window.internalId === id) || null;
}

// Whether the window with this id is on one of the activities.
// Without activities, any window is.
function isOnActivities(id, activities)
{
    if (!reuseOtherActivityDesktops || !activities)
        return true;

    const window = findWindow(id);

    return !window || shareActivity(getActivities(window), activities);
}

// Switches to the desktop unless the window is on another activity only.
function followWindow(window, desktop)
{
    if (isOnCurrentActivity(window))
        workspace.currentDesktop = desktop;
}

// Whether the window is in a state that gives it a dedicated desktop.
function wantsDedicatedDesktop(window)
{
    return (handleMaximized && isWindowMaximized(window)) ||
           (handleFullscreen && window.fullScreen);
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

// Whether the desktop is dedicated to a window on one of the activities,
// or to any window if no activities are given.
function isManagedDesktop(desktop, activities)
{
    if (!desktop)
        return false;

    if (pendingDesktopRemovals.has(desktop.id))
        return true;

    for (const [windowId, state] of savedData)
    {
        if (!state.dedicatedDesktop)
            continue;

        if (state.dedicatedDesktop.id === desktop.id &&
            isOnActivities(windowId, activities))
            return true;
    }

    return false;
}

function createDesktopAt(index, name)
{
    const existingIds = new Set(workspace.desktops.map(desktop => desktop.id));

    workspace.createDesktop(index, name);

    // KWin silently refuses to create a desktop once its limit is reached.
    const isNew = desktop => desktop && !existingIds.has(desktop.id);

    if (isNew(workspace.desktops[index]))
        return workspace.desktops[index];

    return workspace.desktops.find(isNew) || null;
}

function createManagedDesktop(window)
{
    return createDesktopAt(getNextDesktopNumber(), window.caption.toString());
}

function removeManagedDesktop(desktop)
{
    if (!desktop)
        return;

    workspace.removeDesktop(desktop);
}

// Removes a desktop that its window gave up, unless a window of another
// activity still has it as its dedicated desktop. Returns whether it was kept.
function retireDesktop(desktop)
{
    if (nameAfterOwner(desktop))
        return true;

    removeManagedDesktop(desktop);
    return false;
}

function moveToDesktop(window, newDesktop, oldDesktop) {
    const windowId = window.internalId;
    const activities = getActivities(window);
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

    followWindow(window, newDesktop);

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
                        retireDesktop(source);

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
        const kept = source !== undefined && retireDesktop(source);

        pendingDesktopRemovals.delete(oldDesktopId);

        // A source that was kept is a regular desktop in the window's
        // activities only from here on.
        if (kept && enablePanelVisibility)
            updatePanelVisibility();

        compactRow(activities);

    });
}

function moveToNewDesktop(window)
{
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

        const origin = originAt(workspace.currentDesktop);
        const desktop = reuseOtherActivityDesktops
            ? takeDesktopInRow(window)
            : createManagedDesktop(window);

        if (!desktop)
        {
            logWindow(window, "Could not create a dedicated desktop.");
            return;
        }

        state.dedicatedDesktop = desktop;

        if (reuseOtherActivityDesktops)
            updateDedicatedDesktopName(window);

        // A window that is on the desktop already stays where it is. It did
        // not come from anywhere.
        if (window.desktops.length === 1 && window.desktops[0].id === desktop.id)
        {
            setOrigin(state, null);

            if (enablePanelVisibility)
                updatePanelVisibility();

            return;
        }

        setOrigin(state, origin);

        moveToDesktop(window, desktop);
    }
    finally
    {
        finishDesktopTransition(window, state);
    }
}

// The window goes back to the regular desktop before the given desktop, or
// before the one shown.
function restoreDesktop(window, from)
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
        const desktop = workspace.desktops[getUnmanagedDesktopNumber(from)];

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
    const activities = getActivities(window);
    const wasCurrent = desktop && workspace.currentDesktop === desktop && isOnCurrentActivity(window);

    // The window is already being destroyed, so do not assign any of its
    // properties. Only return the workspace to the desktop the window came
    // from, or another valid one, and remove the dedicated desktop that
    // belonged to this window.
    state.dedicatedDesktop = null;
    state.needsEvaluation = false;

    closingWindowId = window.internalId;

    try
    {
        if (desktop)
        {
            retireDesktop(desktop);

            if (wasCurrent)
            {
                const origin = returnToOriginOnClose ? findOrigin(state) : null;

                workspace.currentDesktop = origin || workspace.desktops[getUnmanagedDesktopNumber()];
            }
        }

        compactRow(activities);
    }
    finally
    {
        closingWindowId = null;
    }

    purgeState(window);
}

// Where a window that gets a dedicated desktop comes from: the desktop, and
// the window that desktop is dedicated to, because that window may be on
// another desktop by the time this one is closed.
function originAt(desktop)
{
    const owner = findDesktopOwner(desktop);

    return { desktopId: desktop.id, windowId: owner ? owner.internalId : null };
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

    const owner = findDesktopOwner(state.dedicatedDesktop) || window;

    state.dedicatedDesktop.name = owner.caption.toString();
}

// The window a dedicated desktop is named after. If activities share the
// desktop, that is the window of the current one.
function findDesktopOwner(desktop)
{
    let owner = null;

    for (const window of workspace.windowList())
    {
        const state = findState(window);

        if (!state || !state.dedicatedDesktop || state.dedicatedDesktop.id !== desktop.id)
            continue;

        if (isOnCurrentActivity(window))
            return window;

        owner = owner || window;
    }

    return owner;
}

// Names the desktop after its window. Returns whether it has one.
function nameAfterOwner(desktop)
{
    const owner = findDesktopOwner(desktop);

    if (owner)
        desktop.name = owner.caption.toString();

    return owner !== null;
}

//
// Returns true if the current desktop already
// belongs to a managed window of the same class.
//
function sameClassDesktop(window)
{
    const windowClass = getWindowClass(window);
    const currentDesktop = workspace.currentDesktop;
    const activities = getActivities(window);

    for (const [windowId, state] of savedData)
    {
        if (!state.dedicatedDesktop)
            continue;

        if (state.resourceClass !== windowClass)
            continue;

        if (state.dedicatedDesktop.id === currentDesktop.id &&
            isOnActivities(windowId, activities))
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

//
// Rows of dedicated desktops
//
// With reuseOtherActivityDesktops, the dedicated desktops of an activity form
// a row without gaps. A window that needs a dedicated desktop takes a desktop
// that only a window of another activity has. A desktop is never inserted
// into the row, because that would leave every other activity with an empty
// desktop in the middle. Instead, the dedicated windows that follow in the
// same activities each move on by one desktop, and they move back when a
// desktop is given up. Windows of other activities are never moved.
//

// The first desktop is never shared, so that it stays available for regular
// windows.
function isFirstDesktop(desktop)
{
    return workspace.desktops[0].id === desktop.id;
}

// Whether nothing of the window's activities is on the desktop or has it as
// its dedicated desktop.
function isDesktopFree(desktop, window)
{
    const activities = getActivities(window);

    return !isManagedDesktop(desktop, activities) &&
           !workspace.windowList().some(other =>
               other.internalId !== window.internalId &&
               other.internalId !== closingWindowId &&
               !other.desktopWindow &&
               !other.dock &&
               shareActivity(getActivities(other), activities) &&
               isOnDesktop(other, desktop.id));
}

// Whether the desktop can become the window's dedicated desktop as well: a
// window of another activity has it, and it is free in the window's own.
function isShareableDesktop(desktop, window)
{
    return !isFirstDesktop(desktop) &&
           findDesktopOwner(desktop) !== null &&
           isDesktopFree(desktop, window);
}

// The window the desktop is dedicated to in the activities, if it can simply
// be moved to another desktop: it is on exactly these activities, is the only
// window of them there and is neither being dragged nor on its way to the
// desktop, which it is not on yet then.
function shiftableOwner(desktop, activities)
{
    let owner = null;

    for (const window of workspace.windowList())
    {
        const state = findState(window);
        const dedicated = state !== null && state.dedicatedDesktop !== null &&
                          state.dedicatedDesktop.id === desktop.id;

        if (window.internalId === closingWindowId ||
            window.desktopWindow ||
            window.dock ||
            !shareActivity(getActivities(window), activities) ||
            (!dedicated && !isOnDesktop(window, desktop.id)))
        {
            continue;
        }

        if (!dedicated || state.drag ||
            !isOnDesktop(window, desktop.id) || window.desktops.length !== 1 ||
            !sameActivities(getActivities(window), activities))
        {
            return null;
        }

        owner = window;
    }

    return owner;
}

// Plans how to make room for the window at the index. Returns the windows to
// move on, in order, and the desktop that takes the last of them, which is
// null if that needs a new last desktop. Returns null if something in the way
// cannot be moved.
function planShift(window, index)
{
    const activities = getActivities(window);
    const desktops = Array.from(workspace.desktops);
    const chain = [];

    for (let i = index; i < desktops.length; ++i)
    {
        const mover = chain.length > 0 ? chain[chain.length - 1] : window;

        if (isShareableDesktop(desktops[i], mover))
            return { chain, target: desktops[i] };

        const owner = shiftableOwner(desktops[i], activities);

        if (!owner)
            return null;

        chain.push(owner);
    }

    return { chain, target: null };
}

// Gives the window another dedicated desktop and returns the one it leaves.
function moveDedicatedWindow(window, desktop)
{
    const state = getState(window);
    const previous = state.dedicatedDesktop;

    state.dedicatedDesktop = desktop;
    window.desktops = [desktop];
    updateDedicatedDesktopName(window);

    return previous;
}

// Moves each window to the desktop of the next one and the last one to the
// target. Returns the desktop that the first window leaves.
function shiftWindows(chain, target)
{
    let free = target;

    for (let i = chain.length - 1; i >= 0; --i)
        free = moveDedicatedWindow(chain[i], free);

    return free;
}

// Whether a window that is on none of the activities has the desktop as its
// dedicated one.
function isDedicatedElsewhere(desktop, activities)
{
    for (const [windowId, state] of savedData)
    {
        if (state.dedicatedDesktop &&
            state.dedicatedDesktop.id === desktop.id &&
            !isOnActivities(windowId, activities))
            return true;
    }

    return false;
}

// Returns the desktop that becomes the window's dedicated desktop, after
// making room for it if necessary, or null if there is none.
function takeDesktopInRow(window)
{
    const index = getNextDesktopNumber();
    const desktops = Array.from(workspace.desktops);

    // A free desktop before the place for the new window, so that no gap
    // stays open. This is the window's own desktop if it is free.
    const before = desktops.slice(0, index).find(desktop => isShareableDesktop(desktop, window));

    if (before)
        return before;

    // Nothing that another activity has follows, so a desktop can be
    // inserted as usual without leaving that activity a gap.
    const activities = getActivities(window);

    if (!desktops.slice(index).some(desktop => isDedicatedElsewhere(desktop, activities)))
        return createManagedDesktop(window);

    const plan = planShift(window, index);

    if (plan && plan.target)
        return shiftWindows(plan.chain, plan.target);

    if (!plan)
    {
        // Something that follows cannot move on. A free desktop after it
        // will do as well.
        const after = desktops.slice(index).find(desktop => isShareableDesktop(desktop, window));

        if (after)
            return after;
    }

    const last = createDesktopAt(workspace.desktops.length, window.caption.toString());

    if (!last)
        return null;

    return plan ? shiftWindows(plan.chain, last) : last;
}

// Moves the dedicated windows of the activities back by one desktop wherever
// the desktop before theirs is free for them, so that no empty desktop stays
// in the middle of their row. A desktop that nobody has anymore is removed.
function compactRow(activities)
{
    if (!reuseOtherActivityDesktops)
        return;

    let moved = false;

    for (let i = 1; i + 1 < workspace.desktops.length; ++i)
    {
        const free = workspace.desktops[i];
        const next = workspace.desktops[i + 1];
        const owner = shiftableOwner(next, activities);

        if (!owner || !isShareableDesktop(free, owner))
            continue;

        const follow = workspace.currentDesktop.id === next.id && isOnCurrentActivity(owner);

        moveDedicatedWindow(owner, free);

        if (follow)
            workspace.currentDesktop = free;

        retireDesktop(next);

        // The desktops may have changed. Start over.
        moved = true;
        i = 0;
    }

    if (moved && enablePanelVisibility)
        updatePanelVisibility();
}

// Dedicated desktops are named after their window. A desktop with any other
// name is one the user set up.
function isNamedAfterWindow(desktop)
{
    return workspace.windowList().some(window =>
        isOnDesktop(window, desktop.id) && String(window.caption) === desktop.name);
}

// Whether the window is the only one in its activities that the desktop can
// be dedicated to. Regular windows that may open on a dedicated desktop are
// allowed next to it: those of the same app, or any if desktops are not
// exclusive.
function isOnlyOwner(desktop, window)
{
    const activities = getActivities(window);
    const windowClass = getWindowClass(window);

    return !workspace.windowList().some(other =>
        other.internalId !== window.internalId &&
        !other.desktopWindow &&
        !other.dock &&
        isOnDesktop(other, desktop.id) &&
        shareActivity(getActivities(other), activities) &&
        (wantsDedicatedDesktop(other) ||
         (exclusiveDesktops && getWindowClass(other) !== windowClass)));
}

//
// When the script starts, a maximized or fullscreen window is taken to be on
// its dedicated desktop if no other window can own that desktop, and the
// desktop is named after a window on it and is not the first one. This
// restores the dedicated desktops after the script was reloaded: KWin was
// restarted, or the script was disabled and enabled again, which is what it
// takes to apply changed settings. Returns whether the desktop was taken.
//
function adoptExistingDesktop(window)
{
    const state = findState(window);

    if (!state || window.minimized || window.desktops.length !== 1 ||
        !wantsDedicatedDesktop(window) ||
        (enableIfOnlyOne && workspace.screens.length > 1))
    {
        return false;
    }

    const desktop = window.desktops[0];

    if (isFirstDesktop(desktop) || !isNamedAfterWindow(desktop) || !isOnlyOwner(desktop, window))
        return false;

    logWindow(window, "Keeping its desktop as dedicated desktop.");

    if (handleMaximized && isWindowMaximized(window))
        state.maximizedMode = MAXIMIZED;

    state.resourceClass = getWindowClass(window);
    state.dedicatedDesktop = desktop;
    updateDedicatedDesktopName(window);

    return true;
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
                {
                    const source = state.dedicatedDesktop;
                    state.dedicatedDesktop = null;
                    nameAfterOwner(source);
                }
                if (ownedSource || closeEmptyAfterDrag)
                    removeVacatedDesktop(drag.from);
            }

            evaluateWindow(window);

            // The drop target only matters for this evaluation.
            state.dropDesktopId = null;

            compactRow(getActivities(window));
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
    // No window has a dedicated desktop while more screens
    // are in use than the script is limited to.
    //
    if (isDedicationSuspended())
    {
        logWindow(window, "Skipping because multiple monitors are connected.");

        // A window that still has a dedicated desktop gives it up.
        if (isManaged(window))
            restoreDesktop(window, state.dedicatedDesktop);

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
// Screens
//

// enableIfOnlyOne limits the script to a single screen. While more are in
// use, no window has a dedicated desktop. Windows give up their desktops as
// soon as a second screen is in use, and get them back once the screens have
// been left alone for the settle time, in milliseconds: a screen that goes to
// sleep or wakes up, and a dock that is plugged in, take the other screens
// away for a moment. settledScreenCount is the number of screens that this
// has arrived at.
const screenSettleTime = 2000;

// Counts the changes, so that only the last one of a series is acted on.
let screenChanges = 0;

// Whether windows have to do without dedicated desktops for now.
function isDedicationSuspended()
{
    return enableIfOnlyOne && settledScreenCount > 1;
}

// The desktop the window is on, or is being moved to.
function destinationOf(window)
{
    const state = findState(window);

    // While it is being moved, the window is on all desktops.
    if (state && state.moveDestinationId !== null)
        return workspace.desktops.find(desktop => desktop.id === state.moveDestinationId) || null;

    // A window on several desktops has no desktop of its own to show.
    return window.desktops.length === 1 ? window.desktops[0] : null;
}

// Looks at every window again, because whether windows have a dedicated
// desktop has changed for all of them at once. A window that gives up its
// desktop goes back to the regular desktop before it. Afterwards the active
// window is shown and active as before or, if there is none, the workspace
// shows the desktop it showed.
function evaluateAllWindows()
{
    // The desktop may be removed in the course of this, and KWin activates
    // another window with every desktop it is made to show.
    const shownId = workspace.currentDesktop.id;
    const active = workspace.activeWindow;
    const origin = originAt(workspace.currentDesktop);

    for (const window of workspace.windowList())
    {
        const state = findState(window);

        // Only windows the script handles.
        if (!state || !state.tracked)
            continue;

        const wasManaged = isManaged(window);

        // What was not handled before is looked at afresh.
        state.maximizedMode = handleMaximized && isWindowMaximized(window) ? MAXIMIZED : 0;
        evaluateWindow(window);

        // The windows come from the desktop that was shown, not from the
        // desktop of the window handled before them.
        if (!wasManaged && isManaged(window))
            setOrigin(state, origin);
    }

    // Show the window that was active, wherever it is now, or else the
    // desktop that was shown.
    const desktop = (active && destinationOf(active)) ||
                    workspace.desktops.find(d => d.id === shownId);

    // A desktop that is gone, or about to go, cannot be shown.
    if (!desktop || pendingDesktopRemovals.has(desktop.id))
        return;

    workspace.currentDesktop = desktop;

    // Give the focus back.
    if (active)
        workspace.activeWindow = active;
}

function screensChanged()
{
    // Without the setting the screens make no difference.
    if (!enableIfOnlyOne)
    {
        settledScreenCount = workspace.screens.length;
        return;
    }

    const change = ++screenChanges;

    // With several screens, act as soon as KWin is done with the change.
    // With a single one, wait until the screens have settled.
    delayedCall(workspace.screens.length > 1 ? 1 : screenSettleTime, function() {

        // The screens have changed again in the meantime.
        if (change !== screenChanges)
            return;

        const before = settledScreenCount;
        settledScreenCount = workspace.screens.length;

        // Only one screen becoming several, or several becoming one, matters.
        if ((before > 1) !== (settledScreenCount > 1))
        {
            log("Screens changed. Looking at all windows again.");
            evaluateAllWindows();
        }

    });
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

// A window that joins an activity where its desktop is already dedicated to
// another window needs a desktop of its own.
function activitiesChanged(window)
{
    const state = getState(window);
    const desktop = state.dedicatedDesktop;

    if (desktop)
    {
        state.dedicatedDesktop = null;

        if (isManagedDesktop(desktop, getActivities(window)))
        {
            nameAfterOwner(desktop);
            evaluateWindow(window);
        }
        else
        {
            state.dedicatedDesktop = desktop;
            updateDedicatedDesktopName(window);
        }
    }

    // The window left a row and joined another.
    compactRow(getCurrentActivities());
    compactRow(getActivities(window));

    if (enablePanelVisibility)
        updatePanelVisibility();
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
    // Activities
    //
    if (window.activitiesChanged)
    {
        window.activitiesChanged.connect(function() {

            if (reuseOtherActivityDesktops)
                activitiesChanged(window);

        });
    }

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
        isManagedDesktop(workspace.currentDesktop, getCurrentActivities())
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

// Without reuseOtherActivityDesktops a desktop is dedicated to one window.
// Every other window that had it gets a desktop of its own.
function splitSharedDesktops()
{
    const taken = new Set();

    for (const window of workspace.windowList())
    {
        const state = findState(window);

        if (!state || !state.dedicatedDesktop)
            continue;

        if (taken.has(state.dedicatedDesktop.id))
        {
            state.dedicatedDesktop = null;
            evaluateWindow(window);
        }
        else
        {
            taken.add(state.dedicatedDesktop.id);
        }
    }
}

function reloadConfig()
{
    const dedication = dedicationSettings();
    const panels = enablePanelVisibility;
    const shared = reuseOtherActivityDesktops;

    loadConfig();
    log("Settings read again.");

    if (shared && !reuseOtherActivityDesktops)
        splitSharedDesktops();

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

    // Screens that come and go, see "Screens".
    if (workspace.screensChanged)
        workspace.screensChanged.connect(screensChanged);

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
                        followWindow(window, desktop);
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

    let adopted = false;

    for (const window of workspace.windowList())
        adopted = adoptExistingDesktop(window) || adopted;

    if (adopted && enablePanelVisibility)
        updatePanelVisibility();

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
        // A window that opens maximized or fullscreen takes a desktop that is
        // only dedicated in another activity. For any other window, a desktop
        // that is dedicated in some activity is no place to stay.
        const dedicated = wantsDedicatedDesktop(window)
            ? isManagedDesktop(workspace.currentDesktop, getActivities(window))
            : isManagedDesktop(workspace.currentDesktop);

        if (dedicated &&
            !sameClassDesktop(window) &&
            exclusiveDesktops)
        {
            logWindow(window,
                "Moving unrelated window to unmanaged desktop.");

            const newDesktop = workspace.desktops[getUnmanagedDesktopNumber()];
            window.desktops = [newDesktop];

            followWindow(window, newDesktop);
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

    // Which desktops are dedicated, and to which window, depends on the
    // activity.
    if (workspace.currentActivityChanged)
    {
        workspace.currentActivityChanged.connect(function() {

            if (!reuseOtherActivityDesktops)
                return;

            for (const window of workspace.windowList())
            {
                if (isManaged(window))
                    updateDedicatedDesktopName(window);
            }

            if (enablePanelVisibility)
                updatePanelVisibility();

        });
    }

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
