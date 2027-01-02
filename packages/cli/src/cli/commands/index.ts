import { removedScoutVerbError } from "../removed-verbs.ts";
import type { ScoutCommandContext } from "../context.ts";

export type ScoutCommandHandler = (context: ScoutCommandContext, args: string[]) => Promise<void>;

export type ScoutCommandName =
    | "permission-hook"
  | "desktop"
  | "app"
  | "brief"
  | "status"
  | "quarantine"
  | "lifecycle"
  | "hooks"
  | "hook"
  | "hub"
  | "notify"
  | "operator"
  | "skills"
  | "run"
  | "ask"
  | "reply"
  | "announce"
  | "show"
  | "post"
  | "track"
  | "desk"
  | "workspace"
  | "agent"
  | "alias"
  | "memory"
  | "roster"
  | "broadcast"
  | "card"
  | "channel"
  | "chat"
  | "room"
  | "config"
  | "connections"
  | "crew"
  | "settings"
  | "decision"
  | "deputy"
  | "permissions"
  | "diff"
  | "checkpoint"
  | "browser"
  | "computer"
  | "sandbox"
  | "wag"
  | "address"
  | "wm"
  | "down"
  | "doctor"
  | "report"
  | "feedback"
  | "env"
  | "home"
  | "storage"
  | "flight"
  | "work"
  | "play"
  | "work-retry"
  | "worktree"
  | "worktrees"
  | "init"
  | "instance"
  | "service"
  | "inbox"
  | "install"
  | "integration"
  | "board"
  | "boards"
  | "label"
  | "latest"
  | "recent"
  | "check"
  | "hosts"
  | "machines"
  | "match"
  | "mcp"
  | "menu"
  | "extensions"
  | "mesh"
  | "monitor"
  | "observer"
  | "observers"
  | "pair"
  | "ps"
  | "prompt"
  | "providers"
  | "restart"
  | "role"
  | "runtimes"
  | "route"
  | "where"
  | "locate"
  | "query"
  | "execute"
  | "search"
  | "scope"
  | "send"
  | "session"
  | "server"
  | "setup"
  | "speak"
  | "voice"
  | "statusline"
  | "tail"
  | "traces"
  | "tell"
  | "tui"
  | "up"
  | "uninstall"
  | "update"
  | "deliver"
  | "wait"
  | "watch"
  | "web"
  | "auth"
  | "logout"
  | "who"
  | "whoami"
  | "here";

export async function loadScoutCommandHandler(name: ScoutCommandName): Promise<ScoutCommandHandler> {
  if (removedScoutVerbError(name, [])) return async (_context, args) => { throw removedScoutVerbError(name, args)!; };
  switch (name) {
    case "integration":
      return (await import("./integration.ts")).runIntegrationCommand;
    case "board":
    case "boards":
      return (await import("./board.ts")).runBoardCommand;
    case "desktop":
    case "app":
      return (await import("./app.ts")).runAppCommand;
    case "quarantine":
      return (await import("./quarantine.ts")).runQuarantineCommand;
    case "lifecycle":
      return (await import("./lifecycle.ts")).runLifecycleCommand;
    case "hooks":
      return (await import("./hooks.ts")).runHooksCommand;
    case "hook":
      return (await import("./hook.ts")).runHookCommand;
    case "hub":
      return (await import("./hub.ts")).runHubCommand;
    case "status":
      return (await import("./status.ts")).runStatusCommand;
    case "reply":
      return (await import("./reply.ts")).runReplyCommand;
    case "skills":
      return (await import("./skills.ts")).runSkillsCommand;
    case "run":
      return (await import("./skills.ts")).runNamedSkillCommand;
    case "ask":
      return (await import("./ask.ts")).runAskCommand;
    case "announce":
      return (await import("./announce.ts")).runAnnounceCommand;
    case "notify":
      return (await import("./notify.ts")).runNotifyCommand;
    case "show":
      return (await import("./show.ts")).runShowCommand;
    case "post":
      return (await import("./post.ts")).runPostCommand;
    case "track":
      return (await import("./track.ts")).runTrackCommand;
    case "desk": {
      const { runDeskCommand } = await import("./desk.ts");
      return (context, args) => runDeskCommand(context, args, async (ctx, argv) => {
        const { runMenuCommand } = await import("./menu.ts");
        await runMenuCommand(ctx, argv);
      });
    }
    case "workspace":
      return (await import("./workspace.ts")).runWorkspaceCommand;
    case "agent":
      return (await import("./agent.ts")).runAgentCommand;
    case "alias":
      return (await import("./alias.ts")).runAliasCommand;
    case "memory":
      return (await import("./memory.ts")).runMemoryCommand;
    case "roster":
      return (await import("./roster.ts")).runRosterCommand;
    case "card":
      return (await import("./card.ts")).runCardCommand;
    case "chat":
      return (await import("./chat.ts")).runChatCommand;
    case "room":
      return (await import("./room.ts")).runRoomCommand;
    case "channel":
      return (await import("./channel.ts")).runChannelCommand;
    case "config":
      return (await import("./config.ts")).runConfigCommand;
    case "crew":
      return (await import("./crew.ts")).runCrewCommand;
    case "settings":
      return async (context, args) => (await import("./settings.ts")).runSettingsCommand(context, args);
    case "decision":
      return (await import("./decision.ts")).runDecisionCommand;
    case "deputy":
      return (await import("./deputy.ts")).runDeputyCommand;
    case "permissions":
      return (await import("./permissions.ts")).runPermissionsCommand;
    case "diff":
      return (await import("./diff.ts")).runDiffCommand;
    case "checkpoint":
      return (await import("./checkpoint.ts")).runCheckpointCommand;
    case "browser":
      return (await import("./browser.ts")).runBrowserCommand;
    case "computer":
      return (await import("./computer.ts")).runComputerCommand;
    case "sandbox":
      return (await import("./sandbox.ts")).runSandboxCommand;
    case "wag":
      return (await import("./wag.ts")).runWagCommand;
    case "address":
      return (await import("./address.ts")).runAddressCommand;
    case "wm":
      return (await import("./wm.ts")).runWmCommand;
    case "down":
      return (await import("./down.ts")).runDownCommand;
    case "report":
      return (await import("./report.ts")).runReportCommand;
    case "feedback":
      return (await import("./report.ts")).runFeedbackCommand;
    case "doctor":
      return (await import("./doctor.ts")).runDoctorCommand;
    case "env":
      return (await import("./env.ts")).runEnvCommand;
    case "home":
      return (await import("./home.ts")).runHomeCommand;
    case "storage":
      return (await import("./storage.ts")).runStorageCommand;
    case "instance":
      return (await import("./instance.ts")).runInstanceCommand;
    case "service":
      return (await import("./service.ts")).runServiceCommand;
    case "flight":
      return (await import("./flight.ts")).runFlightCommand;
    case "work":
      return (await import("./work.ts")).runWorkCommand;
    case "play":
      return (await import("./play.ts")).runPlayCommand;
    case "work-retry":
      return (await import("./work-retry.ts")).runWorkRetryCommand;
    case "worktree":
      return (await import("./worktree.ts")).runWorktreeCommand;
    case "worktrees":
      return (await import("./worktrees.ts")).runWorktreesCommand;
    case "init":
      return (await import("./init.ts")).runInitCommand;
    case "inbox":
      return (await import("./inbox.ts")).runInboxCommand;
    case "install":
      return async (context, args) => (await import("./install.ts")).runInstallCommand(context, args, {
        runLinuxUpdate: async (...input) => (await import("./update.ts")).runUpdateCommand(...input),
      });
    case "label":
      return (await import("./label.ts")).runLabelCommand;
    case "latest":
      return (await import("./latest.ts")).runLatestCommand;
    case "machines":
      return (await import("./machines.ts")).runMachinesCommand;
    case "match":
      return (await import("./match.ts")).runMatchCommand;
    case "mcp":
      return (await import("./mcp.ts")).runMcpCommand;
    case "menu":
      return (await import("./menu.ts")).runMenuCommand;
    case "extensions":
      return (await import("./extensions.ts")).runExtensionsCommand;
    case "mesh":
      return (await import("./mesh.ts")).runMeshCommand;
    case "monitor":
      return (await import("./monitor.ts")).runMonitorCommand;
    case "observer":
    case "observers":
      return (await import("./observer.ts")).runObserverCommand;
    case "pair":
      return (await import("./pair.ts")).runPairCommand;
    case "ps":
      return (await import("./ps.ts")).runPsCommand;
    case "prompt":
      return (await import("./prompt.ts")).runPromptCommand;
    case "providers":
      return (await import("./providers.ts")).runProvidersCommand;
    case "restart":
      return (await import("./restart.ts")).runRestartCommand;
    case "role":
      return (await import("./role.ts")).runRoleCommand;
    case "runtimes":
      return (await import("./runtimes.ts")).runRuntimesCommand;
    case "where":
    case "route":
      return (await import("./route.ts")).runRouteCommand;
    case "locate":
      return (await import("./locate.ts")).runLocateCommand;
    case "query":
      return (await import("./query.ts")).runQueryCommand;
    case "execute":
      return (await import("./execute.ts")).runExecuteCommand;
    case "search":
      return (await import("./search.ts")).runSearchCommand;
    case "scope":
      return (await import("./scope.ts")).runScopeCommand;
    case "session":
      return (await import("./session.ts")).runSessionCommand;
    case "server":
      return (await import("./server.ts")).runServerCommand;
    case "setup":
      return (await import("./setup.ts")).runSetupCommand;
    case "voice":
      return (await import("./voice.ts")).runVoiceCommand;
    case "statusline":
      return (await import("./statusline.ts")).runStatuslineCommand;
    case "permission-hook":
      return (await import("./permission-hook.ts")).runPermissionHookCommand;
    case "web":
      return (await import("./web.ts")).runWebCommand;
    case "auth":
      return (await import("./auth.ts")).runAuthCommand;
    case "logout":
      return async (context, args) => (await import("./auth.ts")).runAuthCommand(context, ["logout", ...args]);
    case "tail":
      return (await import("./tail.ts")).runTailCommand;
    case "traces":
      return (await import("./traces.ts")).runTracesCommand;
    case "tui":
      return (await import("./tui.ts")).runTuiCommand;
    case "up":
      return (await import("./up.ts")).runUpCommand;
    case "update":
      return (await import("./update.ts")).runUpdateCommand;
    case "deliver":
      return (await import("./deliver.ts")).runDeliverCommand;
    case "uninstall":
      return (await import("./uninstall.ts")).runUninstallCommand;
    case "wait":
      return (await import("./wait.ts")).runWaitCommand;
    case "watch":
      return (await import("./watch.ts")).runWatchCommand;
    case "who":
      return (await import("./who.ts")).runWhoCommand;
    case "check":
    case "recent":
      return (await import("./recent.ts")).runRecentCommand;
    case "hosts":
      return (await import("./hosts.ts")).runHostsCommand;
    case "connections":
      return (await import("./connections.ts")).runConnectionsCommand;
    case "whoami":
      return (await import("./whoami.ts")).runWhoAmICommand;
    case "brief":
      return (await import("./brief.ts")).runBriefCommand;
    case "here":
      return (await import("./here.ts")).runHereCommand;
  }
  throw new Error(`No handler for reserved command ${name}`);
}
