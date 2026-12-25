# Transport benchmark report

The reproducible runner in `benchmarks/` uses independent Linux browser processes and bounded synthetic traffic. Comparative results and exact configuration are recorded here. Raw data is saved as JSON in `benchmarks/results/`.

```sh
cd benchmarks
npm ci
npx playwright install chromium
npm run bench
```

The browser integration suite has also completed simultaneous 100 MiB transfers in opposite directions between Chromium and Firefox, while three browsers sent PCM frames. See the implementation notes for the engine versions and the local test topology.
