#!/bin/bash

cd "$(dirname "$0")"

echo "Starting Node server..."
xvfb-run -a node server_2.js &
NODE_PID=$!

sleep 2

while true; do
  echo "Starting Pinggy tunnel..."
   
ssh -i ~/.ssh/pinggy_1 -p 443 \
  -R0:localhost:4000 \
  -L5300:localhost:5300 \
  -o StrictHostKeyChecking=no \
  -o ServerAliveInterval=30 \
  zbwKhwKqsNs+force@us.pro.pinggy.io
sleep 10; done

  echo "Pinggy disconnected. Reconnecting in 10 seconds..."
  sleep 10
done

trap "kill $NODE_PID" EXIT
