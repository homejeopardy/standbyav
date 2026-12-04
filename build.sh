#!/bin/zsh
# page.html is the page body (also published as a Claude artifact).
# This wraps it into a standalone about.html for GitHub Pages.
cd "${0:A:h}"
{
  print '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<meta name="description" content="Prompt Corner, the school theatre'"'"'s show-control app: sound, projection and cue lights from one cue list.">'
  sed -n '1,/<\/style>/p' page.html
  print '</head>\n<body>'
  sed -n '/<\/style>/,$p' page.html | sed 1d
  print '</body>\n</html>'
} > about.html
echo "Built about.html"
