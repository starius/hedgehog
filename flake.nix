{
  description = "Dev shell for hedgehog JS repro";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
      in
      {
        devShells.default = pkgs.mkShell {
          buildInputs = [
            pkgs.nodejs_24
            pkgs.ungoogled-chromium
            pkgs.python3
            pkgs.bitcoind
          ];
          shellHook = ''
            export PUPPETEER_EXECUTABLE_PATH=${pkgs.ungoogled-chromium}/bin/chromium
            export PATH=$PWD/node_modules/.bin:$PATH
          '';
        };
      });
}
