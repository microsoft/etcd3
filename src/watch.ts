/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/
import type { IBackoff, IBackoffFactory } from 'cockatiel';
import { EventEmitter } from 'node:events';
import {
  castGrpcErrorMessage,
  ClientRuntimeError,
  EtcdError,
  EtcdInvalidAuthTokenError,
  EtcdWatchStreamEnded,
} from './errors.js';
import { Range } from './range.js';
import type { Rangable } from './range.js';
import * as RPC from './rpc.js';
import { NSApplicator, delay, onceEvent, toBuffer } from './util.js';

const enum State {
  Idle,
  Connecting,
  Connected,
}

const enum QueueState {
  Idle,
  ReadingRevision,
  Attaching,
}

function emitSafely(watcher: Watcher, event: string, ...args: unknown[]) {
  try {
    watcher.emit(event, ...args);
  } catch (e) {
    // Match data handler behavior: listener failures must not break stream bookkeeping.
    setImmediate(() => {
      throw e;
    });
  }
}

/**
 * AttachQueue holds a queue of Watchers waiting to be attached to the server.
 * Etcd does not guarentee that watchers are attached in order, so to properly
 * respond to leases and ensure state is consistent, watchers must be attached
 * one at a time.
 * @internal
 */
class AttachQueue {
  private state = QueueState.Idle;
  private queue: Watcher[] = [];

  constructor(private readonly stream: RPC.IDuplexStream<RPC.IWatchRequest, RPC.IWatchResponse>) {}

  /**
   * Inserts a watcher to be attached to the stream.
   */
  public attach(watcher: Watcher | Watcher[]) {
    this.queue = this.queue.concat(watcher);

    if (this.state === QueueState.Idle) {
      this.readQueue();
    }
  }

  /**
   * Remove the watcher from any pending attach queue.
   */
  public dequeue(watcher: Watcher) {
    this.queue = this.queue.filter(w => w !== watcher);
  }

  /**
   * Dispatches the "create" response to the waiting watcher and fires the
   * next one as necessary.
   */
  public handleCreate(res: RPC.IWatchResponse): Watcher {
    const watcher = this.queue.shift();
    if (!watcher) {
      throw new ClientRuntimeError('Could not find watcher corresponding to create response');
    }

    if (!res.canceled) {
      (watcher as { id: string }).id = res.watch_id;
      emitSafely(watcher, 'connected', res);
      this.readQueue();
    }
    return watcher;
  }

  /**
   * Halts future operations on the queue.
   */
  public destroy() {
    this.setState(QueueState.Idle);
    this.queue = [];
  }

  /**
   * Reads the next watcher to create off the queue and attaches it.
   */
  private readQueue() {
    if (this.queue.length === 0) {
      this.setState(QueueState.Idle);
      return;
    }

    const watcher = this.queue[0];
    this.setState(QueueState.Attaching);
    const request = { create_request: watcher.request };
    emitSafely(watcher, 'connecting', request);
    this.stream.write(request);
  }

  private setState(state: QueueState) {
    this.state = state;
  }
}

/**
 * The WatchManager is a singleton that exists in namespaces to handle watching
 * multiple keys in a single GRPC stream. The underlying stream will only be
 * alive if there's at least one watcher.
 *
 * This class is not exposed externally.
 */
export class WatchManager {
  /**
   * Current state of the watcher.
   */
  private state = State.Idle;

  /**
   * The current GRPC stream, if any.
   */
  private stream: RPC.IDuplexStream<RPC.IWatchRequest, RPC.IWatchResponse> | null = null;

  /**
   * List of attached watchers.
   */
  private watchers: Watcher[] = [];

  /**
   * Set of watchers we're currently closing.
   */
  private expectedClosers = new Set<Watcher>();

  /**
   * Queue for attaching watchers. Unique and re-created per stream.
   */
  private queue: AttachQueue | null = null;

  /**
   * Current backoff value.
   */
  private backoff: IBackoff<void>;

  constructor(
    private readonly client: RPC.WatchClient,
    private readonly initialBackoff: IBackoffFactory<void>,
    private readonly invalidateAuthentication: () => void = () => undefined,
  ) {
    this.backoff = initialBackoff.next();
  }

  /**
   * Attach registers the watcher on the connection.
   */
  public attach(watcher: Watcher) {
    this.watchers.push(watcher);

    switch (this.state) {
      case State.Idle:
        this.establishStream();
        break;
      case State.Connecting:
        break;
      case State.Connected:
        this.getQueue().attach(watcher);
        break;
      default:
        throw new ClientRuntimeError(`Unknown watcher state ${this.state}`);
    }
  }

  /**
   * Detaches a watcher from the connection.
   */
  public detach(watcher: Watcher): Promise<void> {
    // If we aren't connected, just remove the watcher, easy.
    if (this.state !== State.Connected) {
      this.expectedClosers.delete(watcher);
      this.watchers = this.watchers.filter(w => w !== watcher);
      watcher.markTerminal();
      return Promise.resolve();
    }

    // If we're awaiting an ID to come back, wait for that to happen or for
    // us to lose connection, whichever happens first.
    if (watcher.id === null) {
      this.expectedClosers.add(watcher);
      return new Promise((resolve, reject) => {
        const removeListeners = () => {
          watcher.removeListener('connected', detach);
          watcher.removeListener('disconnected', detach);
          watcher.removeListener('end', end);
        };
        const detach = () => {
          removeListeners();
          this.detach(watcher).then(resolve, reject);
        };
        const end = () => {
          removeListeners();
          resolve();
        };
        // These lifecycle handlers must run before user listeners, which may
        // throw and stop EventEmitter from invoking later listeners.
        watcher.prependOnceListener('connected', detach);
        watcher.prependOnceListener('disconnected', detach);
        watcher.prependOnceListener('end', end);
      });
    }

    // If the watcher does have an ID, mark that we expect to close it and
    // run the cancellation request. The 'end' event will get fired when
    // the cancellation comes back, or if we reconnect and see that we
    // wanted to cancel the Watcher.
    this.expectedClosers.add(watcher);
    this.getStream().write({ cancel_request: { watch_id: watcher.id } });
    return onceEvent(watcher, 'end').then(async () => {
      // There seem to be some bug(?) in grpc-js where if we call another
      // method in the same task when the stream ended, then we get a GRPC
      // "14 UNAVAILABLE" error. Adding any kind of task boundary resolve this.
      await delay(0);
    });
  }

  /**
   * Returns the current GRPC stream, *throwing* if we aren't in a state where
   * we can get the stream. Calls here are only valid if state == Connected
   */
  private getStream() {
    if (this.state !== State.Connected) {
      throw new ClientRuntimeError('Cannot call getStream() if state != Connected');
    }
    if (!this.stream) {
      throw new ClientRuntimeError('Expected the watcher stream to exist while state == Connected');
    }

    return this.stream;
  }

  private getQueue() {
    if (this.state !== State.Connected || !this.queue) {
      throw new ClientRuntimeError('Expected the watcher queue to exist while state == Connected');
    }

    return this.queue;
  }

  /**
   * Establishes a GRPC watcher stream, if there are any active watcher.
   */
  private establishStream() {
    if (this.state !== State.Idle) {
      throw new ClientRuntimeError('Cannot call establishStream() if state != Idle');
    }

    // possible we reconnect and watchers are removed in the meantime
    if (this.watchers.length === 0) {
      return;
    }

    // clear anyone who is in the process of closing, we won't re-add them
    this.expectedClosers.forEach(watcher => {
      this.watchers = this.watchers.filter(w => w !== watcher);
      watcher.markTerminal();
      emitSafely(watcher, 'end');
    });
    this.expectedClosers.clear();

    this.state = State.Connecting;

    this.client
      .watch()
      .then(stream => {
        let terminated = false;
        const handleTermination = (err: Error) => {
          if (terminated) {
            return;
          }
          terminated = true;
          this.handleError(err);
        };

        this.state = State.Connected;
        this.queue = new AttachQueue(stream);
        this.stream = stream
          .on('data', res =>
            res.created ? this.handleCreatedResponse(res) : this.handleResponse(res),
          )
          .on('error', handleTermination)
          .on('end', () => handleTermination(new EtcdWatchStreamEnded()));

        // possible watchers are remove while we're connecting.
        if (this.watchers.length === 0) {
          return this.destroyStream();
        }

        this.getQueue().attach(this.watchers);
      })
      .catch(err => this.handleError(err));
  }

  /**
   * Closes the currently attached watcher stream.
   */
  private destroyStream() {
    if (this.state !== State.Connected) {
      throw new ClientRuntimeError('Cannot call establishStream() if state != Connected');
    }
    if (this.watchers.length > 0) {
      throw new ClientRuntimeError('Cannot call destroyStream() with active watchers');
    }

    this.getStream().cancel();
    this.getQueue().destroy();
  }

  /**
   * Handles an error emission on the current stream. Emits a message out to
   * all attached watchers and tries to reconnect.
   */
  private handleError(err: Error) {
    if (this.state === State.Connected) {
      this.getQueue().destroy();
      this.getStream().cancel();
    }
    this.state = State.Idle;

    this.watchers.forEach(watcher => {
      emitSafely(watcher, 'disconnected', err);
      (watcher as { id: null }).id = null;
    });

    setTimeout(() => {
      if (this.state === State.Idle) {
        this.establishStream();
      }
    }, this.backoff.duration);

    this.backoff = this.backoff.next() ?? this.backoff;
  }

  /**
   * Handles a cancel update, gracefully closing the watcher if it's expected,
   * or emitting an error if it's not.
   */
  private handleCancelResponse(watcher: Watcher, res: RPC.IWatchResponse) {
    this.watchers = this.watchers.filter(w => w !== watcher);
    watcher.markTerminal();

    if (this.expectedClosers.has(watcher)) {
      this.expectedClosers.delete(watcher);
      emitSafely(watcher, 'end');
      return;
    }

    emitSafely(watcher, 'error', castGrpcErrorMessage(`Watcher canceled: ${res.cancel_reason}`));
  }

  /**
   * Emits a data update on the target watcher.
   */
  private handleUpdateResponse(watcher: Watcher, res: RPC.IWatchResponse) {
    try {
      watcher.emit('data', res);
    } catch (e) {
      // throw any user errors in a new microtask so they don't get handled
      // as a stream error.
      setImmediate(() => {
        throw e;
      });
    }
  }

  /**
   * Handles the creation of a new watcher from etcd.
   */
  private handleCreatedResponse(res: RPC.IWatchResponse) {
    if (
      res.canceled &&
      castGrpcErrorMessage(res.cancel_reason) instanceof EtcdInvalidAuthTokenError
    ) {
      // The stream was opened with a token that etcd no longer accepts. Reopen
      // it with a new token so that every watcher resumes from its revision.
      this.invalidateAuthentication();
      this.getStream().cancel();
      return;
    }

    this.backoff = this.initialBackoff.next();
    const watcher = this.getQueue().handleCreate(res);
    if (res.canceled) {
      try {
        this.handleCancelResponse(watcher, res);
      } finally {
        if (this.watchers.length === 0) {
          this.destroyStream();
        } else {
          // Older etcd servers stop reading the stream after rejecting a creation.
          this.getStream().cancel();
        }
      }
    }
  }

  /**
   * Dispatches some a watch response on the event stream.
   */
  private handleResponse(res: RPC.IWatchResponse) {
    this.backoff = this.initialBackoff.next();
    const watcher = this.watchers.find(w => w.id === res.watch_id);
    if (!watcher) {
      if (res.canceled) {
        return;
      }
      throw new ClientRuntimeError('Failed to find watcher for IWatchResponse');
    }

    if (!res.canceled) {
      this.handleUpdateResponse(watcher, res);
      return;
    }

    try {
      this.handleCancelResponse(watcher, res);
    } finally {
      if (this.watchers.length === 0) {
        this.destroyStream();
      }
    }
  }
}

export const operationNames = {
  put: RPC.FilterType.Nodelete,
  delete: RPC.FilterType.Noput,
};

/**
 * WatchBuilder is used for creating etcd watchers. The created watchers are
 * resilient against disconnections, automatically resubscribing and replaying
 * changes when reconnecting.
 *
 * ```
 * const client = new Etcd3();
 *
 * client.watch()
 *   .key('foo')
 *   .create()
 *   .then(watcher => {
 *     watcher
 *       .on('disconnected', () => console.log('disconnected...'))
 *       .on('connected', () => console.log('successfully reconnected!'))
 *       .on('put', res => console.log('foo got set to:', res.value.toString()));
 *   });
 * ```
 */
export class WatchBuilder {
  private request: RPC.IWatchCreateRequest = { progress_notify: true };

  constructor(
    private readonly manager: WatchManager,
    private readonly namespace: NSApplicator,
  ) {}

  /**
   * Sets a single key to be watched.
   */
  public key(key: string | Buffer): this {
    this.request.key = toBuffer(key);
    return this;
  }
  /**
   * Prefix instructs the watcher to watch all keys with the given prefix.
   */
  public prefix(value: string | Buffer): this {
    return this.inRange(Range.prefix(value));
  }

  /**
   * inRange instructs the builder to watch keys in the specified byte range.
   */
  public inRange(r: Rangable): this {
    const range = Range.from(r);
    this.request.key = range.start;
    this.request.range_end = range.end;
    return this;
  }

  /**
   * Requests only changes for the given kinds of operations.
   */
  public only(...operations: (keyof typeof operationNames)[]): this {
    this.request.filters = operations.map(op => operationNames[op]);
    return this;
  }

  /**
   * Instructs the watcher to return the previous key/value pair in updates.
   */
  public withPreviousKV(): this {
    this.request.prev_kv = true;
    return this;
  }

  /**
   * Watch starting from a specific revision.
   */
  public startRevision(revision: string): this {
    this.request.start_revision = revision;
    return this;
  }

  /**
   * watcher() creates but does not connect the watcher. Use create() instead;
   * this is mostly for testing purposes.
   * @private
   */
  public watcher(): Watcher {
    return new Watcher(this.manager, this.namespace, this.namespace.applyToRequest(this.request));
  }

  /**
   * Resolves the watch request into a Watcher, and fires off to etcd.
   */
  public create(): Promise<Watcher> {
    const watcher = this.watcher();
    return Promise.race([
      onceEvent(watcher, 'connected').then(() => watcher),
      onceEvent(watcher, 'error').then(err => Promise.reject(err)),
    ]);
  }
}

/**
 * The Watcher is an event emitter that handles watching on a key or set
 * of keys. See {@link WatchBuilder} for a usage example.
 * @noInheritDoc
 */
export class Watcher extends EventEmitter implements AsyncDisposable {
  /**
   * id is the watcher's ID in etcd. This is `null` initially and during
   * reconnections, only populated while the watcher is idle.
   */
  public readonly id: string | null = null;

  private terminal = false;
  private cancelPromise: Promise<void> | undefined;
  private resumeRevision: string | undefined;

  /**
   * @internal
   */
  constructor(
    private readonly manager: WatchManager,
    private readonly namespace: NSApplicator,
    public readonly request: RPC.IWatchCreateRequest,
  ) {
    super();
    if (request.start_revision !== undefined && BigInt(request.start_revision) !== 0n) {
      this.resumeRevision = String(request.start_revision);
    }
    this.manager.attach(this);

    this.on('data', changes => {
      changes.events.forEach(ev => {
        ev.kv.key = this.namespace.unprefix(ev.kv.key);
        if (ev.prev_kv) {
          ev.prev_kv.key = this.namespace.unprefix(ev.prev_kv.key);
        }

        this.emit(ev.type.toLowerCase(), ev.kv, ev.prev_kv);
      });

      this.updateRevision(changes);
    });

    this.on('connected', changes => {
      if (this.resumeRevision === undefined) {
        this.updateRevision(changes);
      } else {
        this.request.start_revision = this.resumeRevision;
      }
    });
  }

  /**
   * connecting is fired when we send a request to etcd to queue this watcher.
   */
  public on(event: 'connecting', handler: (req: RPC.IWatchRequest) => void): this;

  /**
   * connected is fired after etcd acknowledges the watcher is connected.
   * When this event is fired, `id` will already be populated.
   */
  public on(event: 'connected', handler: (res: RPC.IWatchResponse) => void): this;

  /**
   * data is fired when etcd reports an update
   * on one of the keys being watched.
   */
  public on(event: 'data', handler: (res: RPC.IWatchResponse) => void): this;

  /**
   * put is fired, in addition to `data`, when a key is created
   * or updated in etcd.
   */
  public on(event: 'put', handler: (kv: RPC.IKeyValue, previous?: RPC.IKeyValue) => void): this;

  /**
   * delete is fired, in addition to `data`, when a key is deleted from etcd.
   */
  public on(event: 'delete', handler: (kv: RPC.IKeyValue, previous?: RPC.IKeyValue) => void): this;

  /**
   * end is fired after the watcher is closed normally. Like Node.js streams,
   * end is NOT fired if `error` is fired.
   */
  public on(event: 'end', handler: () => void): this;

  /**
   * disconnected is fired if the watcher is disconnected from etcd. The
   * watcher will automatically attempt to reconnect when this occurs. When
   * this event is fired, `id` will still be populated if it was previously.
   */
  public on(event: 'disconnected', handler: (res: EtcdError) => void): this;

  /**
   * error is fired if a non-recoverable error occurs that prevents the watcher
   * from functioning. This generally occurs if etcd unexpectedly canceled our
   * lease, which can occur if (for example) we don't have permission to read
   * the watched key or range. When this event is fired, `id` will still be
   * populated if it was previously.
   */
  public on(event: 'error', handler: (err: EtcdError) => void): this;
  /**
   * Implements EventEmitter.on(...).
   */
  public on(event: string, handler: (...args: any[]) => void): this {
    return super.on(event, handler);
  }

  /**
   * lastRevision returns the lossless bigint latest/resume revision for this
   * watcher. After observing a complete cluster revision `N`, this is `N + 1`.
   * While etcd is sending a fragmented revision, this remains `N` until its
   * final response. Resuming from `N` may replay already observed events, but
   * prevents skipping later fragments from the same revision. This will be
   * `null` until the watcher has a resume revision.
   */
  public lastRevision(): bigint | null {
    const revision = this.resumeRevision;
    return revision === undefined ? null : BigInt(revision);
  }

  /**
   * Cancels the watcher.
   */
  public cancel(): Promise<void> {
    if (this.terminal) {
      return Promise.resolve();
    }

    return (this.cancelPromise ??= this.manager.detach(this));
  }

  /** Cancels this watcher when used with `await using`. */
  public [Symbol.asyncDispose](): Promise<void> {
    return this.cancel();
  }

  /**
   * @internal
   */
  public markTerminal() {
    this.terminal = true;
  }

  /**
   * Updates the current revision based on the revision in the watch header.
   */
  private updateRevision(req: RPC.IWatchResponse) {
    this.resumeRevision = (
      req.fragment ? BigInt(req.header.revision) : BigInt(req.header.revision) + 1n
    ).toString();
    this.request.start_revision = this.resumeRevision;
  }
}
