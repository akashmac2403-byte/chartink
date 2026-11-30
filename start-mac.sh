#!/bin/bash
# Starts the scanner on this Mac. Open http://localhost:3000 in Chrome after it says "listening".
cd "$(dirname "$0")"
if [ ! -f .env ]; then echo "Pehle .env file banao (.env.example dekho)."; exit 1; fi
if ! command -v node >/dev/null; then echo "Node install nahi hai: https://nodejs.org se LTS install karo."; exit 1; fi
echo "Scanner chal raha hai. Is Terminal window ko band mat karna. Band karna ho to Ctrl+C."
# caffeinate: Mac ko sone nahi deta jab tak scanner chal raha hai
exec caffeinate -i node --env-file=.env server.js
