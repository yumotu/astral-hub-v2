import { readFileSync, writeFileSync } from 'node:fs'
const read = (file) => readFileSync('dist/' + file, 'utf8')
const html = read('index.html')
  .replace(
    /<link rel="stylesheet"[^>]*href="\.\/([^"]+)"[^>]*>/,
    (_, file) => '<style>' + read(file) + '</style>',
  )
  .replace(
    /<script type="module"[^>]*src="\.\/([^"]+)"[^>]*><\/script>/,
    (_, file) =>
      '<script type="module">' +
      read(file).replaceAll('</script', '<\\/script') +
      '</script>',
  )
if (!html.includes('<style>') || !html.includes('<script type="module">'))
  throw Error('Missing inline assets')
writeFileSync('../docs/demo-v2.html', html)
