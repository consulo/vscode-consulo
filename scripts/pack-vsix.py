import json, os, sys, zipfile
from xml.sax.saxutils import escape

root = sys.argv[1]
out_dir = sys.argv[2]
pkg = json.load(open(os.path.join(root, 'package.json')))
name, version, publisher = pkg['name'], pkg['version'], pkg['publisher']

files = []
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if d not in ('node_modules', '.git', '.vscode', '.consulo', '.idea', 'scripts', '.github')]
    for f in filenames:
        if f.endswith('.vsix'):
            continue
        full = os.path.join(dirpath, f)
        files.append((full, 'extension/' + os.path.relpath(full, root).replace(os.sep, '/')))

content_types = ('<?xml version="1.0" encoding="utf-8"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + ''.join('<Default Extension=".%s" ContentType="%s"/>' % (e, t) for e, t in [
        ('json', 'application/json'), ('js', 'application/javascript'), ('md', 'text/markdown'),
        ('svg', 'image/svg+xml'), ('png', 'image/png'), ('ttf', 'font/ttf'), ('vsixmanifest', 'text/xml'), ('txt', 'text/plain')])
    + '</Types>')

manifest = '''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="%(name)s" Version="%(version)s" Publisher="%(publisher)s" />
    <DisplayName>%(display)s</DisplayName>
    <Description xml:space="preserve">%(description)s</Description>
    <Tags></Tags>
    <Categories>Programming Languages</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="%(engine)s" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
    </Properties>%(icon_meta)s
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />%(icon_asset)s
  </Assets>
</PackageManifest>
''' % {
    'name': escape(name), 'version': escape(version), 'publisher': escape(publisher),
    'display': escape(pkg.get('displayName', name)), 'description': escape(pkg.get('description', '')),
    'engine': escape(pkg['engines']['vscode']),
    'icon_meta': ('\n    <Icon>extension/%s</Icon>' % escape(pkg['icon'])) if pkg.get('icon') else '',
    'icon_asset': ('\n    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/%s" Addressable="true" />' % escape(pkg['icon'])) if pkg.get('icon') else ''}

target = os.path.join(out_dir, '%s-%s.vsix' % (name, version))
with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('[Content_Types].xml', content_types)
    z.writestr('extension.vsixmanifest', manifest)
    for full, arc in sorted(files, key=lambda x: x[1]):
        z.write(full, arc)
print(target, len(files), 'files', os.path.getsize(target), 'bytes')
