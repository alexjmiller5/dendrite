{ lib, python3, stdenvNoCC, makeWrapper }:

stdenvNoCC.mkDerivation {
  pname = "dendrite";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./client;
    fileset = ./client;
  };
  nativeBuildInputs = [ makeWrapper ];
  doCheck = true;
  nativeCheckInputs = [ python3 ];
  __darwinAllowLocalNetworking = true;
  checkPhase = "PYTHONDONTWRITEBYTECODE=1 python3 test_dendrite.py";
  installPhase = ''
    install -Dm644 dendrite $out/share/dendrite/dendrite
    makeWrapper ${lib.getExe python3} $out/bin/dendrite --add-flags $out/share/dendrite/dendrite
  '';
  meta = {
    description = "Delivers expected email to the coding agent working on its task";
    platforms = lib.platforms.unix;
    mainProgram = "dendrite";
  };
}
