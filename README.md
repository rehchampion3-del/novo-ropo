# Site App Futebol - Bem Lay

## Descricao
Site de analise estatistica de futebol com foco em lay (apostas contra). Calcula probabilidades de placares 2x3, 3x3, 3x2 e oferece links para casas de apostas (Sportfy, Ticklay, Betional).

## Arquivos
- `index.html` - Frontend completo (HTML + CSS + JS embutidos, ~1MB)
- `server.js` - Servidor Express com autenticacao basica
- `package.json` - Dependencias (express, sqlite3, etc)
- `schema.sql` - Schema do banco de dados
- `render.yaml` - Configuracao de deploy no Render

## Funcionalidades Principais

### Placares (scoreChips)
- Gera botoes clicaveis para 2x3, 3x3, 3x2
- Cada botao tem `data-label` e `data-chance` (porcentagem)
- Ao clicar, exibe porcentagem de chance de acerto
- Verde indica o melhor (menor chance = melhor para lay)

### Casas de Aposta (houseBar)
- Links para Sportfy, Ticklay, Betional
- Salva link especifico por jogo (localStorage)
- Se nao tiver link salvo, abre a home da casa
- Copia nome do jogo para busca manual

### Autenticacao (via variaveis de ambiente)
- Credenciais configuradas via variaveis de ambiente (NAO armazenar em texto simples)

### Deploy
- URL: https://app-futbol-reeh.onrender.com
- Hospedagem: Render.com
- rootDirectory: server

## Estrutura do index.html
- Linhas 1-297: CSS (3 blocos de estilo)
- Linhas 298-400: HTML (estrutura da pagina)
- Linhas 400-1050: JavaScript (funcoes de calculo, renderizacao, eventos)

## Funcoes Importantes
- `scoreChips(e)` - Gera botoes de placares com porcentagens
- `houseBar(r)` - Gera links de casas de apostas por jogo
- `layBox(r,e)` - Calculadora de lay por jogo
- `myBets()` - REMOVIDA (secao "Minhas entradas" removida)
- `drawFeatured()` - Renderiza jogos em destaque

## Tecnologias
- Frontend: HTML/CSS/JS puro (sem framework)
- Backend: Express.js + SQLite
- Deploy: Render.com

## Como Rodar Localmente
```bash
cd server
npm install
npm start
```
Acesse: http://localhost:3000
# Deploy trigger Fri Jan  1 18:11:33     2027
