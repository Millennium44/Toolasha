import { describe, expect, test, vi, beforeEach } from 'vitest';

let messageHandlers;
let socketHandlers;

vi.mock('./websocket.js', () => {
    messageHandlers = new Map();
    socketHandlers = new Map();

    return {
        default: {
            on: vi.fn((event, handler) => {
                messageHandlers.set(event, handler);
            }),
            onSocketEvent: vi.fn((event, handler) => {
                socketHandlers.set(event, handler);
            }),
        },
    };
});

beforeEach(() => {
    vi.resetModules();
});

describe('ConnectionState', () => {
    test('transitions to connected on init_character_data', async () => {
        // Arrange
        const { default: connectionState } = await import('./connection-state.js');
        const onReconnected = vi.fn();
        connectionState.on('reconnected', onReconnected);

        // Act
        const handler = messageHandlers.get('init_character_data');
        handler({});

        // Assert
        expect(connectionState.isConnected()).toBe(true);
        expect(onReconnected).toHaveBeenCalledTimes(1);
    });

    test('moves to reconnecting on socket open after connected', async () => {
        // Arrange
        const { default: connectionState } = await import('./connection-state.js');
        const initHandler = messageHandlers.get('init_character_data');
        const openHandler = socketHandlers.get('open');

        // Act
        initHandler({});
        openHandler({});

        // Assert
        expect(connectionState.isConnected()).toBe(false);
        expect(connectionState.getState()).toBe('reconnecting');
    });

    test('emits disconnected on socket close', async () => {
        // Arrange
        const { default: connectionState } = await import('./connection-state.js');
        const onDisconnected = vi.fn();
        connectionState.on('disconnected', onDisconnected);

        // Act
        const closeHandler = socketHandlers.get('close');
        closeHandler({ code: 1006 });

        // Assert
        expect(connectionState.getState()).toBe('disconnected');
        expect(onDisconnected).toHaveBeenCalledTimes(1);
    });

    test('the disconnected payload carries the socket the close came from', async () => {
        const { default: connectionState } = await import('./connection-state.js');
        const onDisconnected = vi.fn();
        connectionState.on('disconnected', onDisconnected);
        const socket = {};
        const event = { code: 1005, wasClean: true };

        socketHandlers.get('open')({}, socket);
        socketHandlers.get('close')(event, socket);

        expect(onDisconnected).toHaveBeenCalledWith(expect.objectContaining({ reason: 'socket_close', event, socket }));
    });

    test('a stale close from the character-switch-departing socket does not flip a live connection to disconnected', async () => {
        // During a character switch the departing socket is still open (and still
        // delivering) while the arriving socket has already opened and sent its
        // own init_character_data. webSocketHook.emitSocketEvent passes the
        // originating socket as the handler's second argument specifically so a
        // listener can tell which connection an event came from (see
        // dataManager._isFromActiveSocket for the same pattern on message
        // handlers) — but connection-state's close/error listeners discard it and
        // treat every close as "the connection is gone", regardless of which
        // socket produced it.
        const { default: connectionState } = await import('./connection-state.js');
        const oldSocket = { label: 'old' };
        const newSocket = { label: 'new' };

        const openHandler = socketHandlers.get('open');
        const closeHandler = socketHandlers.get('close');
        const initHandler = messageHandlers.get('init_character_data');

        // Old socket connects and its character logs in.
        openHandler({}, oldSocket);
        initHandler({});
        expect(connectionState.isConnected()).toBe(true);

        // A character switch opens a new socket, which promptly reports its own
        // character.
        openHandler({}, newSocket);
        initHandler({});
        expect(connectionState.isConnected()).toBe(true);

        // The old socket's close arrives late (it was still tearing down). The
        // new socket is live and already confirmed connected — this must not
        // undo that.
        closeHandler({ code: 1000 }, oldSocket);

        expect(connectionState.isConnected()).toBe(true);
        expect(connectionState.getState()).toBe('connected');
    });

    test('a socket that closes while its login is still being handled stays disconnected', async () => {
        const { default: connectionState } = await import('./connection-state.js');
        const onReconnected = vi.fn();
        const socket = {};
        socketHandlers.get('open')({}, socket);
        messageHandlers.get('init_character_data')({});
        connectionState.on('reconnected', onReconnected);

        // A takeover, or the player leaving for the character list, before data-manager has finished
        socketHandlers.get('close')({ code: 1005, wasClean: true }, socket);
        connectionState.handleCharacterInitialized({});

        expect(connectionState.getState()).toBe('disconnected');
        expect(onReconnected).not.toHaveBeenCalled();
    });

    test('a login finishing after the next socket opened does not answer for that socket', async () => {
        const { default: connectionState } = await import('./connection-state.js');
        const onReconnected = vi.fn();
        connectionState.on('reconnected', onReconnected);
        socketHandlers.get('open')({}, { label: 'first' });
        messageHandlers.get('init_character_data')({});

        socketHandlers.get('open')({}, { label: 'second' });
        connectionState.handleCharacterInitialized({});
        expect(connectionState.getState()).toBe('reconnecting');

        messageHandlers.get('init_character_data')({});
        expect(connectionState.isConnected()).toBe(true);
        expect(onReconnected).toHaveBeenCalledTimes(2);
    });

    test("with no open ever seen, the last character's socket closing after a switch does not disconnect", async () => {
        const { default: connectionState } = await import('./connection-state.js');
        const first = { label: 'first' };
        const second = { label: 'second' };
        const login = messageHandlers.get('init_character_data');
        login({}, { socket: first });
        connectionState.handleCharacterInitialized({});

        login({}, { socket: second });
        socketHandlers.get('close')({ code: 1005, wasClean: true }, first);
        connectionState.handleCharacterInitialized({});
        expect(connectionState.getState()).toBe('connected');

        // The socket that is live now still counts
        socketHandlers.get('close')({ code: 1005, wasClean: true }, second);
        expect(connectionState.getState()).toBe('disconnected');
    });

    test('a login whose message was never seen here still connects', async () => {
        const { default: connectionState } = await import('./connection-state.js');
        connectionState.handleCharacterInitialized({});
        expect(connectionState.isConnected()).toBe(true);
    });
});
