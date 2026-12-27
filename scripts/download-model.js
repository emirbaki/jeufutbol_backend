// Puts the embedding model into the image, so the container does not download it at each start.
// Keep the name the same as EmbeddingGenerator.modelName in src/insights/vector-db.service.ts.
// With another name the app still works, but downloads its model at the start.
const { env, pipeline } = require('@xenova/transformers');

env.cacheDir = process.env.XENOVA_CACHE_DIR;

pipeline('feature-extraction', 'Xenova/multilingual-e5-small')
  // Use it once. A package version that cannot run this model must stop the build here.
  .then((embed) => embed('query: test', { pooling: 'mean', normalize: true }))
  .then((output) => console.log(`The model works (${output.data.length} numbers) and is in ${env.cacheDir}`))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
