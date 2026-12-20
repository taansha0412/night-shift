export class InterruptedError extends Error {
  constructor(message = "interrupted by signal") {
    super(message);
    this.name = "InterruptedError";
  }
}

export class TirionDisabledError extends Error {
  constructor(message = "TIRION_ENABLED is not true; issue requires a manual fix invocation") {
    super(message);
    this.name = "TirionDisabledError";
  }
}

export class WorkspaceNotCleanError extends Error {
  constructor(message = "workspace has uncommitted changes; refusing to start a Tirion fix on top of them") {
    super(message);
    this.name = "WorkspaceNotCleanError";
  }
}
