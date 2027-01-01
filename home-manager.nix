{ config, lib, pkgs, ... }:

let
  cfg = config.services.dendrite;
  settings = lib.filterAttrs (_: value: value != null) {
    DENDRITE_URL = cfg.url;
    DENDRITE_TOKEN_COMMAND = builtins.toJSON cfg.tokenCommand;
    DENDRITE_CLAUDE_COMMAND = builtins.toJSON cfg.claudeCommand;
    DENDRITE_MODEL = cfg.model;
    DENDRITE_READ_COMMAND = cfg.readCommand;
    DENDRITE_SOURCES = if cfg.watch.sources == { } then null else builtins.toJSON cfg.watch.sources;
    DENDRITE_HOOKS = if cfg.hooks == { } then null else builtins.toJSON cfg.hooks;
  };
  executable = pkgs.symlinkJoin {
    name = "dendrite-configured";
    paths = [ cfg.package ];
    nativeBuildInputs = [ pkgs.makeWrapper ];
    postBuild = ''
      wrapProgram "$out/bin/dendrite" ${lib.escapeShellArgs (lib.flatten
        (lib.mapAttrsToList (key: value: [ "--set-default" key value ]) settings))}
    '';
    meta.mainProgram = "dendrite";
  };
in {
  options.services.dendrite = {
    enable = lib.mkEnableOption "the Dendrite CLI";
    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./package.nix { };
      description = "Dendrite package to install.";
    };
    url = lib.mkOption {
      type = lib.types.str;
      description = "Address of the Dendrite service.";
    };
    tokenCommand = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      description = "Command that prints this machine's Dendrite token.";
    };
    claudeCommand = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ "claude" ];
      description = "Command that runs Claude for description checks.";
    };
    model = lib.mkOption {
      type = lib.types.str;
      default = "haiku";
      description = "Claude model for description checks.";
    };
    readCommand = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Command shown to agents for reading a message; {id} is the Gmail message ID.";
    };
    hooks = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "Hook source name to the message the worker delivers for its events; {key} is the item's key.";
    };
    watch = {
      enable = lib.mkEnableOption "the periodic check of the Soma triggers this machine has a source for";
      sources = lib.mkOption {
        type = lib.types.attrsOf (lib.types.listOf lib.types.str);
        default = { };
        description = "Source name to the command that lists what matches now. It gets the trigger's filter as its last argument and prints a JSON list of plain keys, or of {key, text} objects for triggers with a description.";
      };
      interval = lib.mkOption {
        type = lib.types.ints.positive;
        default = 300;
        description = "Seconds between checks.";
      };
      launchdLabel = lib.mkOption {
        type = lib.types.str;
        default = "org.dendrite.watch";
        description = "Label for the macOS periodic job.";
      };
    };
    worker = {
      enable = lib.mkEnableOption "the worker that checks descriptions and delivers matches on this machine";
      path = lib.mkOption {
        type = lib.types.str;
        default = "${config.home.profileDirectory}/bin:/usr/bin:/bin:/usr/sbin:/sbin";
        description = "PATH holding agent-wake, soma and Claude.";
      };
      launchdLabel = lib.mkOption {
        type = lib.types.str;
        default = "org.dendrite.worker";
        description = "Label for the macOS login worker.";
      };
    };
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    { home.packages = [ executable ]; }
    (lib.mkIf (cfg.worker.enable && pkgs.stdenv.hostPlatform.isDarwin) {
      launchd.agents.dendrite = {
        enable = true;
        config = {
          Label = cfg.worker.launchdLabel;
          ProgramArguments = [ (lib.getExe executable) "worker" ];
          EnvironmentVariables.PATH = cfg.worker.path;
          RunAtLoad = true;
          KeepAlive = true;
          ThrottleInterval = 30;
          StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/dendrite.log";
        };
      };
    })
    (lib.mkIf (cfg.watch.enable && pkgs.stdenv.hostPlatform.isDarwin) {
      launchd.agents.dendrite-watch = {
        enable = true;
        config = {
          Label = cfg.watch.launchdLabel;
          ProgramArguments = [ (lib.getExe executable) "watch" ];
          EnvironmentVariables.PATH = cfg.worker.path;
          StartInterval = cfg.watch.interval;
          StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/dendrite-watch.log";
        };
      };
    })
  ]);
}
