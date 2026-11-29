//
// Configuration
//

const handleFullscreen      = readConfig("handleFullscreen", true);
const handleMaximized       = readConfig("handleMaximized", true);
const reuseOtherActivityDesktops = readConfig("reuseOtherActivityDesktops", false);
const closeEmptyAfterDrag   = readConfig("closeEmptyAfterDrag", false);
const moveToLast            = readConfig("moveToLast", false);
const enableIfOnlyOne       = readConfig("enableIfOnlyOne", false);
const enablePanelVisibility = readConfig("enablePanelVisibility", false);
const exclusiveDesktops     = readConfig("exclusiveDesktops", true);
const useAbsoluteEnds      = readConfig("useAbsoluteEnds", false);
const smoothAnimationTime   = readConfig("smoothAnimationTime", 700);
const debugMode             = readConfig("debugMode", false);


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

// The window that is being closed. It is still listed, but it occupies no
// desktop anymore.
let closingWindowId = null;

// Names of dedicated desktops from before they were dedicated, by desktop id,
// for when they stay as regular desktops. An empty name marks a desktop the
// script created, which is removed once no window uses it anymore.
const regularNames = new Map();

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

const alwaysSkippedWindows =
    systemSkippedWindows.concat(configSkippedWindows);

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

function getUnmanagedDesktopNumber(activities)
{
    if (!useAbsoluteEnds)
    {
        for (let i = workspace.currentDesktop.x11DesktopNumber - 2; i >= 0; i--)
        {
            if (!isManagedDesktop(workspace.desktops[i], activities))
                return i;
        }
    }

    const index = workspace.desktops.findIndex(desktop => !isManagedDesktop(desktop, activities));

    if (index >= 0)
        return index;

    workspace.createDesktop(0, "");
    if (isManagedDesktop(workspace.desktops[0], activities))
        throw new Error("Cannot create an unmanaged desktop");

    return 0;
}

function getNextDesktopNumber(activities)
{
    if (moveToLast)
    {
        if (!useAbsoluteEnds)
        {
            // Try to find the end of the current block of managed desktops
            for (let i = workspace.currentDesktop.x11DesktopNumber; i < workspace.desktops.length; ++i)
            {
                if (!isManagedDesktop(workspace.desktops[i], activities))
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
// Virtual desktops exist in every activity, but a window only occupies its
// desktop in the activities it is on. With reuseOtherActivityDesktops,
// desktops are therefore judged per activity: a dedicated desktop is a regular
// one in the other activities. Without it, all windows count as sharing an
// activity.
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

// Whether the desktop must outlive its dedication to the given window because
// another activity uses it as well.
function isUsedByOtherActivity(desktop, windowId, activities)
{
    if (!reuseOtherActivityDesktops)
        return false;

    return workspace.windowList().some(other => {

        if (other.internalId === windowId || other.desktopWindow || other.dock)
            return false;

        const state = findState(other);

        if (state && state.dedicatedDesktop && state.dedicatedDesktop.id === desktop.id)
            return true;

        return !shareActivity(getActivities(other), activities) &&
               (isOnDesktop(other, desktop.id) ||
                (state !== null && state.moveDestinationId === desktop.id));

    });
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
    return createDesktopAt(getNextDesktopNumber(getActivities(window)), window.caption.toString());
}

function removeManagedDesktop(desktop)
{
    if (!desktop)
        return;

    const id = desktop.id;

    workspace.removeDesktop(desktop);

    // KWin refuses to remove the last desktop.
    const remaining = workspace.desktops.find(d => d.id === id);

    if (remaining)
        renameReleasedDesktop(remaining);
    else
        regularNames.delete(id);
}

// Removes a desktop that is no longer dedicated to the given window, unless
// another activity still uses it. Returns whether it was kept.
function retireDesktop(desktop, windowId, activities)
{
    if (!isUsedByOtherActivity(desktop, windowId, activities))
    {
        removeManagedDesktop(desktop);
        return false;
    }

    renameReleasedDesktop(desktop);
    return true;
}

function dedicateDesktop(window, state, desktop, regularName)
{
    if (reuseOtherActivityDesktops && !regularNames.has(desktop.id))
        regularNames.set(desktop.id, regularName);

    state.resourceClass = getWindowClass(window);
    state.dedicatedDesktop = desktop;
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
                        retireDesktop(source, windowId, activities);

                    destination = workspace.desktops[getUnmanagedDesktopNumber(activities)];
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

        const kept = source !== undefined && retireDesktop(source, windowId, activities);

        pendingDesktopRemovals.delete(oldDesktopId);

        if (kept)
            closeGap(source, activities);

        removeAbandonedDesktops();

        // A source that was kept is a regular desktop only from here on.
        if (kept && enablePanelVisibility)
            updatePanelVisibility();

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
        const ownDesktop = adoptableDesktop(window, state);

        if (ownDesktop)
        {
            logWindow(window, "Adopting the current desktop as dedicated desktop.");

            dedicateDesktop(window, state, ownDesktop, ownDesktop.name);
            updateDedicatedDesktopName(window);

            if (enablePanelVisibility)
                updatePanelVisibility();

            return;
        }

        // Room right where a new desktop would be inserted, made by moving
        // the dedicated windows that follow on by one desktop.
        const plan = reuseOtherActivityDesktops
            ? planShift(window, getNextDesktopNumber(getActivities(window)))
            : null;
        let room = plan ? plan.target : null;

        if (!room)
        {
            const sharedDesktop = findSharedDesktop(window);

            if (sharedDesktop)
            {
                logWindow(window, "Sharing a desktop that only another activity uses.");

                dedicateDesktop(window, state, sharedDesktop, sharedDesktop.name);
                updateDedicatedDesktopName(window);

                moveToDesktop(window, sharedDesktop);
                return;
            }
        }

        // The windows that follow need a new last desktop. Inserting one in
        // the middle would leave every other activity with an empty desktop
        // there.
        if (!room && plan && plan.chain.length > 0)
        {
            room = createDesktopAt(workspace.desktops.length, window.caption.toString());

            if (!room)
            {
                logWindow(window, "Could not create a dedicated desktop.");
                return;
            }

            // The script created it, whoever moves there.
            regularNames.set(room.id, "");
        }

        if (room)
        {
            logWindow(window, "Making room by moving " + plan.chain.length + " dedicated windows on.");

            const vacated = shiftWindows(plan.chain, room);

            dedicateDesktop(window, state, vacated, vacated.name);
            updateDedicatedDesktopName(window);

            moveToDesktop(window, vacated);
            return;
        }

        const desktop = createManagedDesktop(window);

        if (!desktop)
        {
            logWindow(window, "Could not create a dedicated desktop.");
            return;
        }

        dedicateDesktop(window, state, desktop, "");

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
    const activities = getActivities(window);

    logWindow(window, "Restoring to unmanaged desktop.");

    try
    {
        // A desktop that another activity keeps is a regular one for this
        // window from now on, and may be the one it is restored to.
        if (isUsedByOtherActivity(currentDesktop, window.internalId, activities))
            state.dedicatedDesktop = null;

        const desktop = workspace.desktops[getUnmanagedDesktopNumber(activities)];

        //
        // Clear our state first so recursive events
        // don't think we're still managed.
        //
        state.dedicatedDesktop = null;

        if (desktop.id === currentDesktop.id)
        {
            logWindow(window, "Staying on the desktop, which is regular again.");

            renameReleasedDesktop(currentDesktop);

            if (enablePanelVisibility)
                updatePanelVisibility();

            return;
        }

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
    // properties. Only return the workspace to a valid desktop and remove
    // the dedicated desktop that belonged to this window.
    state.dedicatedDesktop = null;
    state.needsEvaluation = false;

    closingWindowId = window.internalId;

    try
    {
        if (desktop)
        {
            const kept = retireDesktop(desktop, window.internalId, activities);

            if (kept)
                closeGap(desktop, activities);

            if (wasCurrent)
                workspace.currentDesktop = workspace.desktops[getUnmanagedDesktopNumber(activities)];

            // A desktop that was kept is not left through a desktop switch.
            if (kept && enablePanelVisibility)
                updatePanelVisibility();
        }

        removeAbandonedDesktops();
    }
    finally
    {
        closingWindowId = null;
    }

    purgeState(window);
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

// KWin's default name for the desktop. It is derived from another regular
// desktop that still has its default name, so that it is in the user's
// language.
function defaultDesktopName(desktop)
{
    for (const other of workspace.desktops)
    {
        const match = /^(.*\D)\d+$/.exec(other.name);

        if (match &&
            other.id !== desktop.id &&
            !isManagedDesktop(other) &&
            other.name === match[1] + other.x11DesktopNumber)
        {
            return match[1] + desktop.x11DesktopNumber;
        }
    }

    return "Desktop " + desktop.x11DesktopNumber;
}

// Renames a desktop that stays after its window gave it up: after the window
// of another activity it is still dedicated to, otherwise back to its name
// from before it was dedicated.
function renameReleasedDesktop(desktop)
{
    const owner = findDesktopOwner(desktop);

    if (owner)
    {
        desktop.name = owner.caption.toString();
        return;
    }

    const name = regularNames.get(desktop.id);

    if (name === undefined)
        return;

    desktop.name = name || defaultDesktopName(desktop);

    // A desktop the script created stays marked until it is removed.
    if (name)
        regularNames.delete(desktop.id);
}

//
// Removes the desktops the script created that no window uses anymore. Such a
// desktop outlives its window while windows of another activity are on it.
//
function removeAbandonedDesktops()
{
    for (const [id, name] of Array.from(regularNames))
    {
        const desktop = workspace.desktops.find(d => d.id === id);

        if (!desktop)
        {
            regularNames.delete(id);
            continue;
        }

        if (name !== "" ||
            isFirstDesktop(desktop) ||
            isManagedDesktop(desktop) ||
            hasIncomingWindow(desktop) ||
            workspace.windowList().some(w =>
                w.internalId !== closingWindowId && !w.desktopWindow && !w.dock && isOnDesktop(w, id)))
        {
            continue;
        }

        regularNames.delete(id);
        workspace.removeDesktop(desktop);
    }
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

function hasIncomingWindow(desktop, activities)
{
    for (const [windowId, state] of savedData)
        if (state.moveDestinationId === desktop.id &&
            isOnActivities(windowId, activities))
            return true;
    return false;
}

function isOnDesktop(window, desktopId)
{
    return window.desktops.some(desktop => desktop.id === desktopId);
}

// Minimized windows count: a desktop holding one is not vacant.
// With except, only the activities that window is on are considered.
function isDesktopVacant(id, except)
{
    return !workspace.windowList().some(w =>
        w.internalId !== closingWindowId &&
        (!except ||
            (w.internalId !== except.internalId &&
             shareActivity(getActivities(w), getActivities(except)))) &&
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

// The first desktop is never reused, so that it stays available for regular
// windows.
function isFirstDesktop(desktop)
{
    return workspace.desktops[0].id === desktop.id;
}

//
// Returns the window's current desktop if it can become the window's
// dedicated desktop instead of creating a new one, otherwise null. A desktop
// that other activities use is taken unless it is the first one. Any other
// desktop is only taken if it is empty and the maximized window was just
// dropped on it.
//
function adoptableDesktop(window, state)
{
    if (window.desktops.length !== 1)
        return null;

    const desktop = window.desktops[0];
    const shared = isUsedByOtherActivity(desktop, window.internalId, getActivities(window));
    const allowed = shared ? !isFirstDesktop(desktop)
                           : desktop.id === state.dropDesktopId;

    return allowed && isDesktopFree(desktop, window) ? desktop : null;
}

// Whether the window would have the desktop to itself in its activities.
function isDesktopFree(desktop, window)
{
    const activities = getActivities(window);

    return !isManagedDesktop(desktop, activities) &&
           !hasIncomingWindow(desktop, activities) &&
           isDesktopVacant(desktop.id, window);
}

//
// Returns a desktop that exists for another activity anyway and is free in the
// window's activities, so that it can become the window's dedicated desktop
// instead of creating a new one, otherwise null. Desktops no activity uses are
// left alone, and so is the first desktop. The search starts next to the
// current desktop.
//
function findSharedDesktop(window)
{
    if (!reuseOtherActivityDesktops)
        return null;

    const activities = getActivities(window);
    const next = workspace.currentDesktop.x11DesktopNumber;
    const desktops = Array.from(workspace.desktops);

    return desktops.slice(next).concat(desktops.slice(0, next).reverse()).find(desktop =>
        isShareableDesktop(desktop, window)) || null;
}

// Whether the desktop exists for another activity anyway and is free in the
// window's activities, so that it can become the window's dedicated desktop.
function isShareableDesktop(desktop, window)
{
    return !isFirstDesktop(desktop) &&
           isDesktopFree(desktop, window) &&
           isUsedByOtherActivity(desktop, window.internalId, getActivities(window));
}

//
// Shifting dedicated windows
//
// With reuseOtherActivityDesktops, a desktop that is inserted into the row
// leaves an empty desktop in the middle of every other activity, and a
// desktop that is given up but kept for another activity leaves one in the
// window's own. Instead, the dedicated windows that follow in the same
// activities each move by one desktop: on to make room, back to close a gap.
//

function sameActivities(a, b)
{
    return a.length === b.length && a.every(activity => b.includes(activity));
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

        if (window.desktopWindow ||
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

// Plans how to make room for the window at the index without inserting a
// desktop there. Returns the windows to move on, in order, and the desktop
// that takes the last of them, which is null if that needs a new last desktop.
// Returns null if something in the way cannot be moved.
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

    dedicateDesktop(window, state, desktop, desktop.name);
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

// Moves the dedicated windows that follow a desktop which was given up but
// kept back by one desktop each, as long as the desktop they move to is kept
// by another activity anyway. The desktop the last of them leaves is retired.
function closeGap(desktop, activities)
{
    let free = desktop;
    let moved = null;

    for (;;)
    {
        const next = workspace.desktops[free.x11DesktopNumber];
        const owner = next ? shiftableOwner(next, activities) : null;

        if (!owner || !isShareableDesktop(free, owner))
            break;

        free = moveDedicatedWindow(owner, free);
        moved = owner;
    }

    if (moved)
        retireDesktop(free, moved.internalId, activities);
}

// Dedicated desktops are named after their window. A desktop with any other
// name is one the user set up.
function isNamedAfterWindow(desktop)
{
    return workspace.windowList().some(window =>
        isOnDesktop(window, desktop.id) && String(window.caption) === desktop.name);
}

// Whether the window is in a state that gives it a dedicated desktop.
function wantsDedicatedDesktop(window)
{
    return (handleMaximized && isWindowMaximized(window)) ||
           (handleFullscreen && window.fullScreen);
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
// restores the dedicated desktops after the script was reloaded, which
// happens whenever its settings change. Returns whether the desktop was taken.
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

    dedicateDesktop(window, state, desktop, "");
    updateDedicatedDesktopName(window);

    return true;
}

function watchDrag(window, state)
{
    window.interactiveMoveResizeStarted.connect(function() {
        if (window.move && window.desktops.length === 1)
            state.drag = {
                from: window.desktops[0].id,
                maximized: state.maximizedMode === MAXIMIZED
            };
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
                    renameReleasedDesktop(source);
                }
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

// A window that joins an activity where its desktop is already dedicated to
// another window needs a desktop of its own.
function activitiesChanged(window)
{
    const state = getState(window);
    const desktop = state.dedicatedDesktop;

    if (!desktop)
        return;

    state.dedicatedDesktop = null;

    if (isManagedDesktop(desktop, getActivities(window)))
    {
        renameReleasedDesktop(desktop);
        evaluateWindow(window);
    }
    else
    {
        state.dedicatedDesktop = desktop;
    }

    // Whether the desktop is dedicated in the current activity may differ now.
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

    if ((handleMaximized || closeEmptyAfterDrag) && window.interactiveMoveResizeStarted)
        watchDrag(window, getState(window));

    //
    // Maximization
    //
    if (handleMaximized &&
        window.maximizable)
    {
        window.maximizedAboutToChange.connect(function(mode) {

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
    if (handleFullscreen &&
        window.fullScreenable)
    {
        window.fullScreenChanged.connect(function() {

            fullScreenChanged(window);

        });
    }

    //
    // Caption changes
    //
    if ((handleFullscreen && window.fullScreenable) ||
        (handleMaximized && window.maximizable))
    {
        window.captionChanged.connect(function() {

            windowCaptionChanged(window);

        });
    }

    //
    // Activities
    //
    if (reuseOtherActivityDesktops && window.activitiesChanged)
    {
        window.activitiesChanged.connect(function() {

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

    let panelVisibility =
    isManagedDesktop(workspace.currentDesktop, getCurrentActivities())
        ? "dodgewindows"
        : "none";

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
            regularNames.delete(state.dedicatedDesktop.id);
            state.dedicatedDesktop = null;
            state.maximizedMode = 0;
            ++state.moveGeneration;
            state.moveDestinationId = null;

            const window = findWindow(windowId);

            if (window)
            {
                // Wayland may still report fullscreen while restore signals arrive.
                state.transitioning = true;
                try
                {
                    const desktop = workspace.desktops[getUnmanagedDesktopNumber(getActivities(window))];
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

        //
        // Move unrelated windows from the
        // dedicated desktop to an unmanaged desktop.
        //
        if (isManagedDesktop(workspace.currentDesktop, getActivities(window)) &&
            !sameClassDesktop(window) &&
            exclusiveDesktops)
        {
            logWindow(window,
                "Moving unrelated window to unmanaged desktop.");

            const newDesktop = workspace.desktops[getUnmanagedDesktopNumber(getActivities(window))];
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
    if (reuseOtherActivityDesktops && workspace.currentActivityChanged)
    {
        workspace.currentActivityChanged.connect(function() {

            for (const window of workspace.windowList())
            {
                if (isManaged(window))
                    updateDedicatedDesktopName(window);
            }

            if (enablePanelVisibility)
                updatePanelVisibility();

        });
    }

    log("Workspace handlers installed.");
}

log("Initializing...");

install();
