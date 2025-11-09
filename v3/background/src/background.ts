// @ts-ignore: Allow importing compiled JS siblings.
import { Debuggee } from "./debuggee.js";
// @ts-ignore: Allow importing compiled JS siblings.
import { Interception } from "./interception.js";
// @ts-ignore: Allow importing compiled JS siblings.
import { Intercepted } from "./request.js";

type Session = {
  tabId: number;
  debuggee: Debuggee;
  interception: Interception;
  uiPort?: chrome.runtime.Port;
  uiWindowId?: number;
  captureRegistered: boolean;
  requestContinuations: Map<string, Intercepted>;
  responseContinuations: Map<string, Intercepted>;
};

const sessions = new Map<number, Session>();
const windowLookup = new Map<number, number>();
const actionApi = (chrome as any).action;

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith("ui:")) {
    return;
  }
  const tabId = Number(port.name.split(":")[1]);
  if (!sessions.has(tabId)) {
    port.disconnect();
    return;
  }
  const session = sessions.get(tabId)!;
  if (session.uiPort) {
    port.disconnect();
    return;
  }
  session.uiPort = port;
  port.onDisconnect.addListener(() => {
    endSession(tabId, { detachDebugger: true, closeWindow: false });
  });
  port.onMessage.addListener((message) => {
    handleUiMessage(tabId, message);
  });
});

if (actionApi) {
  actionApi.onClicked.addListener(async (tab: chrome.tabs.Tab) => {
    const tabId = tab.id;
    if (tabId === undefined) {
      return;
    }
    if (sessions.has(tabId)) {
      const existing = sessions.get(tabId)!;
      if (existing.uiWindowId) {
        chrome.windows.update(existing.uiWindowId, { focused: true });
      }
      return;
    }
    const debuggee = new Debuggee(tab);
    const interception = Interception.build(debuggee);
    const session: Session = {
      tabId,
      debuggee,
      interception,
      captureRegistered: false,
      requestContinuations: new Map(),
      responseContinuations: new Map(),
    };
    sessions.set(tabId, session);
    try {
      await debuggee.attach();
    } catch (error) {
      sessions.delete(tabId);
      await alertAttachFailure(tabId, tab.url || "");
      return;
    }
    debuggee.waitForDetach().then(() => {
      handleDebuggerDetached(tabId);
    });
    try {
      const uiUrl = new URL(chrome.runtime.getURL("ui/dist/ui/index.html"));
      uiUrl.searchParams.set("tabId", String(tabId));
      const windowInfo = await createUiWindow(uiUrl.toString());
      if (windowInfo.id !== undefined) {
        session.uiWindowId = windowInfo.id;
        windowLookup.set(windowInfo.id, tabId);
      }
    } catch (error) {
      console.error("Failed to create UI window", error);
      await endSession(tabId, { detachDebugger: true, closeWindow: false });
    }
  });
}

chrome.windows.onRemoved.addListener((windowId) => {
  if (!windowLookup.has(windowId)) {
    return;
  }
  const tabId = windowLookup.get(windowId)!;
  windowLookup.delete(windowId);
  endSession(tabId, { detachDebugger: true, closeWindow: false });
});

async function handleUiMessage(tabId: number, message: any) {
  const session = sessions.get(tabId);
  if (!session) {
    return;
  }
  switch (message?.type) {
    case "capture":
      await registerInterception(session, message.pattern || "*");
      break;
    case "continueRequest":
      await continueRequest(session, message.id, message.request);
      break;
    case "continueResponse":
      await continueResponse(session, message.id, message.response);
      break;
    case "getResponseBody":
      await sendResponseBody(session, message.id);
      break;
    case "reloadTab":
      chrome.tabs.reload(tabId, { bypassCache: true });
      break;
    default:
      console.warn("Unknown message from UI", message);
  }
}

async function registerInterception(session: Session, pattern: string) {
  if (session.captureRegistered) {
    return;
  }
  session.captureRegistered = true;
  await session.interception.capture(pattern);
  await session.interception.onRequest(async (req: Intercepted) => {
    session.requestContinuations.set(req.id, req);
    sendToUi(session, {
      type: "onRequest",
      request: JSON.parse(JSON.stringify(req)),
    });
  });
  await session.interception.onResponse(async (res: Intercepted) => {
    session.responseContinuations.set(res.id, res);
    sendToUi(session, {
      type: "onResponse",
      response: JSON.parse(JSON.stringify(res)),
    });
  });
}

async function continueRequest(session: Session, id: string, request: any) {
  const intercepted = session.requestContinuations.get(id);
  if (!intercepted) {
    return;
  }
  session.requestContinuations.delete(id);
  try {
    await intercepted.continueRequest(request || {});
  } catch (error) {
    console.error("Failed to continue request", error);
  }
}

async function continueResponse(session: Session, id: string, response: any) {
  const intercepted = session.responseContinuations.get(id);
  if (!intercepted) {
    return;
  }
  session.responseContinuations.delete(id);
  try {
    await intercepted.continueResponse(response || {});
  } catch (error) {
    console.error("Failed to continue response", error);
  }
}

async function sendResponseBody(session: Session, id: string) {
  const intercepted = session.responseContinuations.get(id);
  if (!intercepted) {
    return;
  }
  try {
    const body = await intercepted.getResponseBody();
    sendToUi(session, { type: "responseBody", id, body });
  } catch (error) {
    console.error("Failed to fetch response body", error);
  }
}

async function alertAttachFailure(tabId: number, tabUrl: string) {
  const message =
    "Failed to attach to " +
    tabUrl +
    " - probably because of enterprise policies.";
  const scripting = (chrome as any).scripting;
  if (!scripting) {
    console.error(message);
    return;
  }
  try {
    await scripting.executeScript({
      target: { tabId },
      func: (msg: string) => alert(msg),
      args: [message],
    });
  } catch (error) {
    console.error("Failed to display alert", error);
  }
}

function sendToUi(session: Session, payload: any) {
  if (!session.uiPort) {
    return;
  }
  try {
    session.uiPort.postMessage(payload);
  } catch (error) {
    console.error("Failed to send message to UI", error);
  }
}

async function createUiWindow(url: string): Promise<chrome.windows.Window> {
  return new Promise((resolve, reject) => {
    chrome.windows.create(
      {
        url,
        type: "popup",
        width: 900,
        height: 800,
      },
      (windowInfo) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
          return;
        }
        if (!windowInfo) {
          reject(new Error("Failed to create UI window"));
          return;
        }
        resolve(windowInfo);
      }
    );
  });
}

async function handleDebuggerDetached(tabId: number) {
  const session = sessions.get(tabId);
  if (!session) {
    return;
  }
  sendToUi(session, { type: "detached" });
  await endSession(tabId, { detachDebugger: false, closeWindow: true });
}

async function endSession(
  tabId: number,
  options: { detachDebugger?: boolean; closeWindow?: boolean }
) {
  const session = sessions.get(tabId);
  if (!session) {
    return;
  }
  sessions.delete(tabId);
  if (session.uiWindowId !== undefined) {
    windowLookup.delete(session.uiWindowId);
  }
  if (options.closeWindow && session.uiWindowId !== undefined) {
    chrome.windows.remove(session.uiWindowId, () => void chrome.runtime.lastError);
  }
  if (options.detachDebugger !== false && !session.debuggee.dead) {
    try {
      await session.debuggee.detach();
    } catch (error) {
      console.error("Failed to detach debugger", error);
    }
  }
  if (session.uiPort) {
    try {
      session.uiPort.disconnect();
    } catch (error) {
      console.error("Failed to disconnect port", error);
    }
  }
  session.requestContinuations.clear();
  session.responseContinuations.clear();
}
