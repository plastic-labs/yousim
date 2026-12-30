import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api as localApi, type Api } from './api';
import { isWholeCommand, parseInput } from '../../core/src/commands';
import {
  terminalConfig, simCommands, metaCommands, commandNames, terminalOnly, keyHints,
  modes, modeIntro, type Mode,
} from './config';
import './index.css';

type SessionMessage = {
  id?: string;
  content: string;
  created_at?: string;
  is_user: boolean;
  kind?: 'auto' | 'error' | 'command' | 'info' | 'help' | 'banner';
};

const modeOf = (session: any): Mode =>
  modes.find((mode) => mode === session.metadata?.mode) ?? 'simulator';

/** A command only the host has, such as signing in. */
export type HostCommand = {
  help: string;
  /** What its argument looks like. Without a match, outside the simulator the line is talk. */
  arg?: RegExp;
  run: (args: string[], sessionId: string | null) => Promise<string>;
};

type AppProps = {
  api?: Api;
  /** Listed by `help`. A name already in `metaCommands` is not supported. A command that changes who is calling must reload the page. */
  commands?: Record<string, HostCommand>;
  /** Shown under the banner. */
  notice?: React.ReactNode;
  /** Show the first session `api` lists, with nowhere to type. */
  readOnly?: boolean;
};

const App: React.FC<AppProps> = ({ api = localApi, commands = {}, notice, readOnly = false }) => {
  const [ready, setReady] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('simulator');
  const [identityId, setIdentityId] = useState<string | null>(null); // chat only: the session whose summary it is
  const [loaded, setLoaded] = useState(false); // false while sessionId's contents are unknown
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [command, setCommand] = useState('');
  const [sending, setSending] = useState(false);
  const [name, setName] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [tempInput, setTempInput] = useState('');
  const [showIntro, setShowIntro] = useState(true);

  const helpCommands = [...metaCommands, ...Object.entries(commands).map(([cmd, { help }]) => [cmd, help])];

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const makeId = () => {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
      return crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  };

  /** Show a failure in the terminal, in place of any reply that never started. */
  const showError = (error: unknown) => {
    console.error(error);
    const content = error instanceof Error ? error.message : String(error);
    setMessages((prev) => [
      ...prev.filter((msg) => msg.content),
      { id: makeId(), content, is_user: false, kind: 'error' },
    ]);
  };

  useEffect(() => {
    const root = document.documentElement;
    const colors = terminalConfig.colors;
    root.style.setProperty('--bg', colors.background);
    root.style.setProperty('--fg', colors.foreground);
    root.style.setProperty('--banner', colors.banner);
    root.style.setProperty('--border', colors.border.color);
    root.style.setProperty('--prompt-default', colors.prompt.default);
    root.style.setProperty('--prompt-host', colors.prompt.host);
    root.style.setProperty('--prompt-user', colors.prompt.user);
    root.style.setProperty('--prompt-input', colors.prompt.input);
    root.style.setProperty('--link', colors.link.text);
    root.style.setProperty('--link-highlight', colors.link.highlightColor);
    root.style.setProperty('--link-highlight-text', colors.link.highlightText);
    root.style.setProperty('--command', colors.commands.textColor);
    root.style.setProperty('--simulator', colors.simulator);
  }, []);

  useEffect(() => {
    // No auth: this UI runs against a local server on your own machine.
    const init = async () => {
      await loadOrCreateSession();
      setReady(true);
    };
    init();
  }, []);

  useEffect(() => {
    if (scrollRef.current && !readOnly) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, showIntro]);

  useEffect(() => {
    if (ready && !sending) {
      inputRef.current?.focus();
    }
  }, [ready, sending]);

  const loadOrCreateSession = async () => {
    try {
      const sessions = await api.getSessions();
      if (sessions.length > 0) {
        // First, so a session that fails to load can still be reset.
        setSessionId(sessions[0].id);
        setMode(modeOf(sessions[0]));
        await openSession(sessions[0]);
      } else {
        await startSession('simulator');
      }
    } catch (error) {
      showError(error);
    }
  };

  const info = (content: string): SessionMessage => ({ id: makeId(), content, is_user: false, kind: 'info' });

  /** Start a session, chatting with an identity already written if one is given. */
  const startSession = async (next: Mode, identity?: { name: string; summary: string }) => {
    const { session_id } = await api.resetSession(next);
    // Before the page moves, so a failure leaves it where it was.
    if (identity) {
      await api.saveSummary(session_id, identity.summary);
      await api.updateSessionMetadata(session_id, { name: identity.name });
    }
    setSessionId(session_id);
    setLoaded(true);
    setMode(next);
    setIdentityId(identity ? session_id : null);
    setName(identity?.name ?? '');
    const intro = identity ? chattingWith(identity.name) : modeIntro[next];
    setMessages(intro ? [info(intro)] : []);
  };

  const chattingWith = (who: string) => `Chatting with ${who}. The first reply takes a while.`;

  const openSession = async (session: any) => {
    const next = modeOf(session);
    const { messages: msgs } = await api.getSession(session.id);
    let source: string = session.id;
    let summary = next === 'simulator' ? null : await api.getSummary(source);
    // The API can also chat with an identity that stays on its own session.
    const built = session.metadata?.constructor_session_id;
    if (next === 'chat' && !summary && built) summary = await api.getSummary((source = built));
    const first: string = msgs[0]?.content ?? '';
    setSessionId(session.id);
    setLoaded(true);
    setMode(next);
    setIdentityId(next === 'chat' && summary ? source : null);
    const again = next === 'constructor' ? '\n(As of the last "done". Type it again to include anything since.)' : '';
    const note = summary ? `Identity summary:\n${summary}${again}` : msgs.length ? '' : modeIntro[next];
    setMessages(note ? (next === 'chat' ? [info(note), ...msgs] : [...msgs, info(note)]) : msgs);
    // Unanswered name prompts leave empty sessions, which still need a name.
    setName(
      msgs.length === 0 && !summary
        ? ''
        : session.metadata?.name ||
            (next === 'constructor' ? first.slice(0, 200) : first.startsWith('/locate ') ? first.slice(8) : '')
    );
  };

  const show = (kind: SessionMessage['kind'], content: string) =>
    setMessages((prev) => [...prev, { id: makeId(), content, is_user: false, kind }]);

  const runMode = async (wanted?: string) => {
    if (!wanted) return show('info', `current mode: ${mode}`);
    const next = modes.find((m) => m === wanted.toLowerCase());
    if (!next) return show('info', `unknown mode "${wanted}": simulator, constructor, or chat`);
    // Read before leaving, so chatting with an identity just built needs no paste.
    if (next === 'chat' && mode === 'constructor' && name) {
      const summary = await api.getSummary(sessionId!);
      if (!summary) return show('info', `Type "done" first, to write ${name} up.`);
      return startSession(next, { name, summary });
    }
    await startSession(next);
    setShowIntro(true);
  };

  /** `sessions` lists what is saved; `session <id>` opens one, by any unique prefix. */
  const runSessions = async (prefix?: string) => {
    const sessions = await api.getSessions();
    if (!prefix) {
      const rows = sessions.map(
        (s) =>
          `${s.id === sessionId ? '*' : ' '} ${s.id.slice(0, 8)}  ` +
          `${s.created_at.slice(0, 16).replace('T', ' ')}  ${modeOf(s).padEnd(11)}  ${s.metadata?.name || '(unnamed)'}`
      );
      show('info', [...rows, '', 'Open one with: session <id>'].join('\n'));
      return;
    }
    const matches = sessions.filter((s) => s.id.startsWith(prefix));
    if (matches.length === 1) await openSession(matches[0]);
    else if (matches.length === 0) show('info', `No session matching "${prefix}".`);
    else show('info', `"${prefix}" matches ${matches.length} sessions. Use more characters.`);
  };

  const runMeta = async (typed: string, cmd: string, args: string[]) => {
    if (cmd === 'clear') {
      setShowIntro(false);
      setMessages([]);
      return;
    }
    if (cmd === 'reset') return handleReset();

    show('command', typed);
    if (commands[cmd]) show('info', await commands[cmd].run(args, sessionId));
    else if (cmd === 'help' || cmd === 'banner') show(cmd, cmd);
    else if (cmd === 'sessions' || cmd === 'session') await runSessions(args[0]);
    else if (cmd === 'mode') await runMode(args[0]);
    else if (cmd === 'model') show('info', await api.model(args.join(' ')));
    else if (cmd === 'export') {
      const { messages: saved } = await api.getSession(sessionId!);
      if (!saved.length) return show('info', 'Nothing to export yet: name an identity first.');
      // Same layout as the CLI's export.
      const text = saved.map((m) => `${m.is_user ? '> ' : ''}${m.content}`.trim()).join('\n\n') + '\n';
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      link.download = `yousim-${name.replace(/[^\w.-]+/g, '-').slice(0, 40)}-${sessionId!.slice(0, 8)}.txt`;
      link.click();
      show('info', `Downloading ${saved.length} messages as ${link.download}`);
    } else show('info', terminalOnly[cmd]);
  };

  const handleReset = async () => {
    if (!sessionId) return;
    try {
      await startSession(mode);
      setHistory([]);
      setHistoryIndex(0);
      setTempInput('');
      setShowIntro(true);
    } catch (error) {
      showError(error);
    }
  };

  const handleCommand = async () => {
    if (sending) return;

    const trimmed = command.trim();
    const parsed = parseInput(trimmed, [...commandNames, ...Object.keys(commands)]);
    const host = parsed.kind === 'meta' ? commands[parsed.name] : undefined;
    // Without a session only the host's commands run: signing in may be the way to get one.
    if (!sessionId && !host) return;
    if (!trimmed && !(name && mode === 'simulator')) return;

    if (trimmed) {
      const nextHistory = [...history, trimmed];
      setHistory(nextHistory);
      setHistoryIndex(nextHistory.length);
    }

    if (
      parsed.kind === 'meta' &&
      (mode === 'simulator' || isWholeCommand(parsed.name, parsed.args, host?.arg))
    ) {
      setCommand('');
      // Held until it lands, or a prompt typed meanwhile goes to the old session.
      setSending(true);
      try {
        await runMeta(trimmed, parsed.name, parsed.args);
      } catch (error) {
        showError(error);
      } finally {
        setSending(false);
      }
      return;
    }

    if (!loaded) {
      show('info', 'This session did not load. Reload the page to try again, or type "reset" for a new one.');
      return;
    }

    if (!sessionId) return;
    setSending(true);

    const appendMessage = (message: SessionMessage) => {
      setMessages((prev) => [...prev, message]);
    };

    const updateMessage = (id: string, chunk: string) => {
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === id ? { ...msg, content: msg.content + chunk } : msg
        )
      );
    };

    const manualStream = async (commandText: string, showUserMessage = true) => {
      const assistantId = makeId();
      if (showUserMessage) {
        appendMessage({
          id: makeId(),
          content: commandText,
          is_user: true,
        });
      }
      appendMessage({
        id: assistantId,
        content: '',
        is_user: false,
      });

      await api.streamManual(sessionId, commandText, (chunk) => updateMessage(assistantId, chunk));
    };

    /** A turn whose reply arrives whole. */
    const ask = async (reply: Promise<string>) => {
      const id = makeId();
      appendMessage({ id: makeId(), content: trimmed, is_user: true });
      appendMessage({ id, content: '', is_user: false });
      updateMessage(id, await reply);
    };

    try {
      if (mode === 'chat') {
        if (!identityId) {
          await api.saveSummary(sessionId, trimmed);
          setIdentityId(sessionId);
          show('info', `Identity summary:\n${trimmed}`);
          show('info', name ? chattingWith(name) : 'What is this identity called?');
        } else if (!name) {
          await api.updateSessionMetadata(sessionId, { name: trimmed });
          setName(trimmed);
          show('info', chattingWith(trimmed));
        } else {
          await ask(api.chat(sessionId, identityId, trimmed));
        }
      } else if (mode === 'constructor') {
        if (!name) {
          await api.updateSessionMetadata(sessionId, { name: trimmed });
          await ask(api.construct(sessionId, trimmed));
          setName(trimmed); // last, as below
        } else if (trimmed === 'done') {
          show('command', trimmed);
          show('info', 'Generating identity summary...');
          show('info', await api.summarize(sessionId));
          show('info', `To talk to ${name}, type: mode chat\nTo change something, keep going and type "done" again.`);
        } else {
          await ask(api.construct(sessionId, trimmed));
        }
      } else if (!trimmed && name) {
        const autoId = makeId();
        appendMessage({
          id: autoId,
          content: '',
          is_user: true,
          kind: 'auto',
        });

        const gaslitCommand = await api.streamAuto(sessionId, (chunk) => updateMessage(autoId, chunk));

        if (gaslitCommand.trim()) {
          await manualStream(gaslitCommand, false);
        }
      } else if (!name) {
        const newName = trimmed;
        await api.updateSessionMetadata(sessionId, { name: newName });
        await manualStream(`/locate ${newName}`);
        // Last, so a failed attempt leaves the name prompt up to try again.
        setName(newName);
      } else {
        await manualStream(trimmed);
      }

      setCommand('');
    } catch (error) {
      showError(error);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  // A pasted summary has paragraphs, which a one-line input would run together.
  const pasting = mode === 'chat' && !identityId;
  const Field = (pasting ? 'textarea' : 'input') as 'input';

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (pasting && (e.key.startsWith('Arrow') || (e.key === 'Enter' && e.shiftKey))) return;
    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        handleCommand();
        break;
      case 'Escape':
        setCommand('');
        break;
      case 'ArrowUp':
        if (historyIndex === history.length) {
          setTempInput(command);
        }
        if (historyIndex > 0) {
          const nextIndex = historyIndex - 1;
          setHistoryIndex(nextIndex);
          setCommand(history[nextIndex]);
        }
        e.preventDefault();
        break;
      case 'ArrowDown':
        if (historyIndex < history.length) {
          const nextIndex = historyIndex + 1;
          setHistoryIndex(nextIndex);
          if (nextIndex === history.length) {
            setCommand(tempInput);
          } else {
            setCommand(history[nextIndex]);
          }
        }
        break;
      case 'Tab':
        e.preventDefault();
        if (!command) return;
        const candidates = [...simCommands.map(([cmd]) => cmd), ...helpCommands.map(([cmd]) => cmd)];
        const match = candidates.find((cmd) => cmd.startsWith(command));
        if (match) {
          setCommand(match);
        }
        break;
      default:
        break;
    }
  };

  const promptNode = useMemo(() => {
    if (sending) {
      return <span className="prompt">LOADING...</span>;
    }
    if (mode === 'chat' && !identityId) {
      return <span className="prompt">Identity summary &gt;&gt;&gt;</span>;
    }
    if (mode !== 'simulator') {
      return <span className="prompt">{name ? (mode === 'chat' ? name : mode) : 'Identity name'}&gt;</span>;
    }
    if (!name) {
      return <span className="prompt">Enter a Name to Simulate &gt;&gt;&gt;</span>;
    }
    return (
      <span className="prompt">
        <span className="prompt-user">{terminalConfig.username}</span>@
        <span className="prompt-host">{terminalConfig.hostname}</span>:$ ~
      </span>
    );
  }, [name, sending, mode, identityId]);

  const renderPromptLine = (content: string, key: string) => (
    <p className="terminal-line" key={key}>
      <span className="prompt">
        <span className="prompt-user">{terminalConfig.username}</span>@
        <span className="prompt-host">{terminalConfig.hostname}</span>:$ ~
      </span>{' '}
      <span className="output">{content}</span>
    </p>
  );

  const renderMessageBlocks = () => {
    const firstTurn = messages.find((msg) => msg.is_user);
    return messages.map((msg, index) => {
      if (msg.kind === 'command') return renderPromptLine(msg.content, msg.id!);
      if (msg.kind === 'help') return <React.Fragment key={msg.id}>{renderHelp()}</React.Fragment>;
      if (msg.kind === 'banner') return <React.Fragment key={msg.id}>{renderBanner()}</React.Fragment>;
      if (msg.kind === 'info') {
        return <p className="terminal-line" key={msg.id}>{msg.content}</p>;
      }
      if (msg.kind === 'error') {
        return (
          <p className="terminal-line error" role="alert" key={msg.id}>
            {msg.content}
          </p>
        );
      }
      if (msg.kind === 'auto') {
        return (
          <div className="terminal-block" key={msg.id || `auto-${index}`}>
            <p className="terminal-line searcher">SIMULATOR CLAUDE:</p>
            <p className="terminal-line searcher">{msg.content}</p>
          </div>
        );
      }

      if (mode !== 'simulator') {
        if (msg.is_user) return renderPromptLine(msg.content, msg.id!);
        return (
          <div className="terminal-block" key={msg.id}>
            <p className="terminal-line simulator">{mode === 'chat' ? name : 'CONSTRUCTOR'}:</p>
            <p className="terminal-line simulator">{msg.content}</p>
          </div>
        );
      }

      const labelClass = msg.is_user ? 'searcher' : 'simulator';
      const label = 'SIMULATOR CLAUDE:';
      const promptContent =
        msg === firstTurn && msg.content.startsWith('/locate ')
          ? msg.content.slice(8)
          : msg.content;

      return (
        <div className="terminal-block" key={msg.id || `${index}-${msg.content}`}> 
          {msg.is_user && renderPromptLine(promptContent, `prompt-${index}`)}
          <p className={`terminal-line ${labelClass}`}>{label}</p>
          <p className={`terminal-line ${labelClass}`}>{msg.content}</p>
        </div>
      );
    });
  };

  const renderHelp = () => (
    <div className="terminal-block">
      {mode === 'simulator' && simCommands.map(([cmd, desc]) => (
        <div className="command-row" key={cmd}>
          <span className="command">{cmd}</span>
          <span>{desc}</span>
        </div>
      ))}
      <div className="terminal-line">&nbsp;</div>
      {helpCommands.map(([cmd, desc]) => (
        <div className="command-row" key={cmd}>
          <span className="command">{cmd}</span>
          <span>{desc}</span>
        </div>
      ))}
      <div className="terminal-line">&nbsp;</div>
      {keyHints.filter(([key]) => mode === 'simulator' || key !== '[Enter]').map(([keyLabel, desc]) => (
        <p className="terminal-line" key={keyLabel}>
          Press <span className="keys">{keyLabel}</span> {desc}
        </p>
      ))}
    </div>
  );

  const renderBanner = () => (
    <div className="terminal-block banner">
      {terminalConfig.ascii.map((line, idx) => (
        <pre key={idx}>{line}</pre>
      ))}
      <div className="terminal-line">&nbsp;</div>
      <div className="terminal-line">Welcome to {terminalConfig.title} {terminalConfig.version}</div>
      {notice && <div className="terminal-line">{notice}</div>}
    </div>
  );

  if (!ready) {
    return (
      <main>
        <div id="bars">
          <div id="bar-1">
            <div>YouSim.x64_x86</div>
          </div>
          <div id="bar-2"></div>
          <div id="bar-3"></div>
          <div id="bar-4"></div>
          <div id="bar-5"></div>
        </div>
        <div id="scroll-zone" ref={scrollRef}>
          <div id="terminal">
            <p className="terminal-line">Loading...</p>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main
      onClick={() => {
        // A drag that selected text ends in a click, and focusing would clear it.
        if (window.getSelection()?.isCollapsed !== false) inputRef.current?.focus();
      }}
    >
      <div id="bars">
        <div id="bar-1">
          <div>YouSim.x64_x86</div>
          <div id="social-buttons">
            <a href="https://x.com/plastic_labs" target="_blank" rel="noreferrer">x</a>
            <a href="https://github.com/plastic-labs" target="_blank" rel="noreferrer">gh</a>
            <a href="https://discord.gg/plasticlabs" target="_blank" rel="noreferrer">dc</a>
          </div>
        </div>
        <div id="bar-2"></div>
        <div id="bar-3"></div>
        <div id="bar-4"></div>
        <div id="bar-5"></div>
      </div>

      <div id="scroll-zone" ref={scrollRef}>
        <div id="terminal">
          {showIntro && (mode === 'simulator' || readOnly) && renderBanner()}
          {showIntro && mode === 'simulator' && !readOnly && renderHelp()}
          {renderMessageBlocks()}
        </div>

        {!readOnly && <div id="input-line">
          <div className="input-row">
            {promptNode}
            <Field
              ref={inputRef}
              className="terminal-input"
              aria-label={pasting ? 'Identity summary' : name ? 'Command' : 'Identity name'}
              {...(pasting ? { rows: 6 } : { type: 'text' })}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={sending}
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
            />
          </div>
        </div>}
      </div>
    </main>
  );
};

export default App;
