import { Injectable } from '@angular/core';
import { InterceptedData } from '../../common/types';

declare const chrome: any;

export class InterceptorRequest {
  readonly id: string;
  method: string;
  readonly host: string;
  readonly path: string;
  readonly query: string;
  type: string;
  url: string;
  headers: Array<{ name: string; value: string; disabled?: boolean }>;
  requestBody?: string;
  status?: number;
  responseHeaders: Array<{ name: string; value: string; disabled?: boolean }>;
  responseBody?: string;
  pendingRequest = false;
  pendingResponse = false;
  hasResponse = false;
  hasResponseBody = false;
  visibleInFilter = false;
  cleared = false;

  constructor(
    private request: InterceptedData,
    private service: InterceptorService,
    pendingRequest = false
  ) {
    this.id = request.id;
    this.method = request.method;
    this.type = request.method;
    this.url = request.url;
    this.headers = request.requestHeaders;
    this.requestBody = request.requestBody;
    const parsedUrl = new URL(this.url);
    this.host = parsedUrl.host;
    this.path = parsedUrl.pathname;
    this.query = parsedUrl.search;
    this.pendingRequest = pendingRequest;
  }

  get pending(): boolean {
    return this.pendingRequest || this.pendingResponse;
  }

  get visible(): boolean {
    return !this.cleared && this.visibleInFilter;
  }

  sendRequest() {
    this.service.continueRequest(this.id, {
      method: this.method,
      url: this.url,
      requestHeaders: this.headers.filter((header) => !header.disabled),
      requestBody: this.requestBody,
    });
    this.pendingRequest = false;
  }

  addResponse(request: InterceptedData, pendingResponse: boolean) {
    this.request = request;
    this.status = request.status;
    this.responseHeaders = request.responseHeaders || [];
    this.pendingResponse = pendingResponse;
    this.hasResponse = true;
  }

  async getResponseBody() {
    if (this.responseBody) {
      return this.responseBody;
    }
    this.responseBody = await this.service.fetchResponseBody(this.id);
    this.hasResponseBody = true;
    return this.responseBody;
  }

  sendResponse() {
    this.service.continueResponse(this.id, {
      status: this.status,
      responseHeaders: this.responseHeaders?.filter((header) => !header.disabled),
      responseBody: this.responseBody,
    });
    this.pendingResponse = false;
  }
}

@Injectable({
  providedIn: 'root',
})
export class InterceptorService {
  enabled = false;
  filters: string[] = [];

  requests: InterceptorRequest[] = [];
  requestMap = new Map<string, InterceptorRequest>();
  changes;

  private waitForChange: Promise<void> = Promise.resolve();
  private triggerChange: (_: any) => void = null;
  private port: any = null;
  private responseBodyResolvers = new Map<string, (body: string) => void>();
  private windowRef: Window | null = null;

  constructor() {
    this.changes = this.getChanges();
  }

  startListening(window: Window) {
    this.windowRef = window;
    const tabId = new URL(window.location.href).searchParams.get('tabId');
    if (!tabId) {
      throw new Error('Missing tab identifier');
    }
    this.port = chrome.runtime.connect({ name: `ui:${tabId}` });
    this.port.onMessage.addListener((message: any) => {
      this.handlePortMessage(message);
    });
    this.port.onDisconnect.addListener(() => {
      this.windowRef?.close();
    });
    this.sendMessage({ type: 'capture', pattern: '*' });
  }

  onRequest(request: InterceptedData) {
    this.addRequest(request, true);
  }

  onResponse(response: InterceptedData) {
    this.addResponse(response, true);
  }

  setFilters(filters: string[]) {
    this.filters = filters;
    this.filterRequests();
    this.triggerChange(0);
  }

  setInterceptEnabled(enabled: boolean) {
    this.enabled = enabled;
  }

  clearSent() {
    for (const request of this.requests) {
      request.cleared = !request.pending;
    }
  }

  reloadTab() {
    this.sendMessage({ type: 'reloadTab' });
  }

  continueRequest(id: string, request: Partial<InterceptedData>) {
    this.sendMessage({ type: 'continueRequest', id, request });
  }

  continueResponse(id: string, response: Partial<InterceptedData>) {
    this.sendMessage({ type: 'continueResponse', id, response });
  }

  fetchResponseBody(id: string): Promise<string> {
    return new Promise((resolve) => {
      this.responseBodyResolvers.set(id, resolve);
      this.sendMessage({ type: 'getResponseBody', id });
    });
  }

  private handlePortMessage(message: any) {
    switch (message?.type) {
      case 'onRequest':
        this.onRequest(message.request);
        break;
      case 'onResponse':
        this.onResponse(message.response);
        break;
      case 'responseBody': {
        const resolver = this.responseBodyResolvers.get(message.id);
        if (resolver) {
          resolver(message.body);
          this.responseBodyResolvers.delete(message.id);
        }
        break;
      }
      case 'detached':
        this.windowRef?.close();
        break;
      default:
        break;
    }
  }

  private sendMessage(payload: any) {
    if (!this.port) {
      return;
    }
    this.port.postMessage(payload);
  }

  private async *getChanges() {
    while (true) {
      await this.waitForChange;
      this.waitForChange = new Promise((res) => {
        this.triggerChange = res;
      });
      yield;
    }
  }

  private addRequest(request: InterceptedData, pendingRequest = false) {
    const intRequest = new InterceptorRequest(request, this, pendingRequest);
    this.requestMap.set(request.id, intRequest);
    intRequest.visibleInFilter = this.filterRequest(intRequest);
    if (!this.enabled || !intRequest.visibleInFilter) {
      intRequest.sendRequest();
    }
    this.requests.push(intRequest);
    if (intRequest.visibleInFilter) {
      this.triggerChange(0);
    }
  }

  private addResponse(response: InterceptedData, pendingResponse = false) {
    if (!this.requestMap.has(response.id)) {
      this.addRequest(response);
    }
    const intRequest = this.requestMap.get(response.id);
    intRequest.addResponse(response, pendingResponse);
    if (!this.enabled || !intRequest.visibleInFilter) {
      intRequest.sendResponse();
    }
    if (intRequest.visibleInFilter) {
      this.triggerChange(0);
    }
  }

  private filterRequests() {
    for (const request of this.requests) {
      request.visibleInFilter = this.filterRequest(request);
    }
  }

  private filterRequest(request: InterceptorRequest) {
    return this.filters.every((filter) =>
      Object.values(request).some((field) => field === filter)
    );
  }
}
