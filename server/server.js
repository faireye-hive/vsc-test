import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import pg from "pg";
import Redis from "ioredis";

dotenv.config();

// Configuração do PostgreSQL
const { Pool } = pg;
const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  max: 10
});

// Configuração do Redis
const redisConfig = {
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  retryStrategy: (times) => {
    const delay = Math.min(times * 50, 2000);
    return delay;
  },
  tls: process.env.REDIS_TLS === 'true' ? { rejectUnauthorized: false } : undefined,
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  connectTimeout: 10000
};

// Configurações avançadas que você já tinha:
const advancedOptions = {
  retryStrategy: (times) => {
    const delay = Math.min(times * 50, 2000);
    return delay;
  },
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  connectTimeout: 10000
};

//const redis = new Redis(redisConfig);
const redis = new Redis(process.env.REDIS_URL,advancedOptions);

// Log de conexão do Redis
redis.on('connect', () => {
  console.log('✅ Redis conectado com sucesso');
});

redis.on('error', (err) => {
  console.error('❌ Erro no Redis:', err.message);
});

const app = express();
app.use(cors());
app.use(express.json());

// Middleware para log de requisições
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
  next();
});

// ========== SISTEMA DE CACHE ATIVO ==========

// Constantes para o cache ativo
const CACHE_UPDATE_INTERVAL = 10 * 60 * 1000; // 10 minutos
const POSTS_RETENTION_HOURS = 24; // Manter posts das últimas 24h
const MAX_POSTS_IN_CACHE = 100000; // Máximo de posts em cache

// Chaves do Redis para cache ativo
const ACTIVE_CACHE_KEY = 'active:posts';
const LAST_UPDATE_KEY = 'active:last_update';
const LAST_POST_DATE_KEY = 'active:last_post_date';

/**
 * Função para converter qualquer data para formato ISO UTC
 */
function toISOUTC(dateString) {
  if (!dateString) return null;
  
  try {
    // Se já estiver no formato ISO UTC, retorna como está
    if (typeof dateString === 'string' && 
        dateString.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)) {
      return dateString;
    }
    
    // Converte para Date e depois para ISO string
    const date = new Date(dateString);
    
    // Verifica se a data é válida
    if (isNaN(date.getTime())) {
      console.warn(`⚠️ Data inválida: ${dateString}`);
      return null;
    }
    
    // Retorna no formato ISO UTC
    return date.toISOString();
  } catch (error) {
    console.error(`❌ Erro ao converter data ${dateString}:`, error);
    return null;
  }
}

/**
 * Função para buscar novos posts desde uma data específica
 */
async function getNewPostsSince(lastDate, limit = 1000) {
  // Converte a data para formato ISO UTC
  const formattedDate = toISOUTC(lastDate);
  
  if (!formattedDate) {
    console.error('❌ Data inválida para busca de novos posts');
    return [];
  }
  
  const sql = `
    SELECT id, title, body, author, "permlink", parent_author, parent_permlink, created,
           last_edited, cashout_time, remaining_till_cashout, last_payout, tags, category,
           json_metadata, root_author, root_permlink, pending_payout_value, author_rewards,
           author_rewards_in_hive, total_payout_value, curator_payout_value, beneficiary_payout_value,
           total_rshares, net_rshares, total_vote_weight, beneficiaries, max_accepted_payout,
           percent_hbd, allow_votes, allow_curation_rewards, deleted
    FROM hafsql."comments"
    WHERE created > $1
    ORDER BY created ASC
    LIMIT $2
  `;

  try {
    console.log(`🔍 Buscando novos posts desde ${formattedDate}`);
    const result = await pool.query(sql, [formattedDate, limit]);
    console.log(`🆕 Encontrados ${result.rows.length} novos posts`);
    return result.rows;
  } catch (error) {
    console.error('❌ Erro ao buscar novos posts:', error.message);
    return [];
  }
}

/**
 * Função para buscar os posts mais recentes (para inicialização)
 */
async function getLatestPosts(hours = 24, limit = 1000) {
  const cutoffTime = new Date().getTime() - (hours * 60 * 60 * 1000);
  const cutoffDate = new Date(cutoffTime).toISOString();
  
  const sql = `
    SELECT id, title, body, author, "permlink", parent_author, parent_permlink, created,
           last_edited, cashout_time, remaining_till_cashout, last_payout, tags, category,
           json_metadata, root_author, root_permlink, pending_payout_value, author_rewards,
           author_rewards_in_hive, total_payout_value, curator_payout_value, beneficiary_payout_value,
           total_rshares, net_rshares, total_vote_weight, beneficiaries, max_accepted_payout,
           percent_hbd, allow_votes, allow_curation_rewards, deleted
    FROM hafsql."comments"
    WHERE created >= $1
    ORDER BY created DESC
    LIMIT $2
  `;

  try {
    const result = await pool.query(sql, [cutoffDate, limit]);
    console.log(`📊 Carregados ${result.rows.length} posts das últimas ${hours} horas`);
    return result.rows;
  } catch (error) {
    console.error('❌ Erro ao buscar posts recentes:', error);
    return [];
  }
}

/**
 * Função para buscar o post mais recente do banco
 */

async function getLatestPostDate() {
  const now = new Date();

  // Converte para ISO 8601 UTC
  const isoDate = now.toISOString();

  console.log(`📅 Data atual usada como referência: ${isoDate}`);

  return isoDate;
}

/**
 * Atualiza o cache ativo automaticamente
 */
async function updateActiveCache() {
  try {
    console.log('🔄 Iniciando atualização do cache ativo...');
    
    // Obtém a data do último post e O CONTEÚDO ATUAL DO CACHE
    let lastPostDate = await redis.get(LAST_POST_DATE_KEY);
    const cachedPostsJson = await redis.get(ACTIVE_CACHE_KEY);
    
    // CONDIÇÃO DE INICIALIZAÇÃO:
    // Se não houver data OU se não houver posts no cache (cache vazio/perdido)
    if (!lastPostDate || !cachedPostsJson) {
      console.log('🚀 Inicialização completa (Primeira execução ou Cache vazio)...');
      
      // Busca posts das últimas 24 horas
      console.log('📥 Buscando histórico das últimas 24 horas...');
      const recentPosts = await getLatestPosts(24, 550);
      
      if (recentPosts.length > 0) {
        // Armazena no Redis
        await redis.set(ACTIVE_CACHE_KEY, JSON.stringify(recentPosts));
        
        // CORREÇÃO 1: Encontra o post mais recente do lote de inicialização
        let newestPost = recentPosts[0];
        for (const post of recentPosts) {
            // Compara as datas para garantir que pegamos o post mais novo
            if (new Date(post.created) > new Date(newestPost.created)) {
                newestPost = post;
            }
        }
        const createdDate = new Date(newestPost.created);
        const date24hAgo = new Date(createdDate.getTime() - 24 * 60 * 60 * 1000);
        
        const newDate = toISOUTC(date24hAgo);
        
        if (newDate) {
          await redis.set(LAST_POST_DATE_KEY, newDate);
          console.log(`📅 Data de referência atualizada (Inicialização): ${newDate}`);
        }
        
        console.log(`✅ Cache inicializado/restaurado com ${recentPosts.length} posts`);
      }
      
    } else {
      // Lógica de atualização incremental (cache existente)
      console.log(`🔍 Cache existente. Buscando posts novos desde ${lastPostDate}`);
      
      const formattedLastDate = toISOUTC(lastPostDate);
      const newPosts = await getNewPostsSince(formattedLastDate, 550);
      
      if (newPosts.length > 0) {
        let currentPosts = JSON.parse(cachedPostsJson);
        
        const existingIds = new Set(currentPosts.map(p => p.id));
        const uniqueNewPosts = newPosts.filter(post => !existingIds.has(post.id));
        
        // Adiciona e limpa
        currentPosts = [...uniqueNewPosts, ...currentPosts];
        const cutoffTime = new Date().getTime() - (POSTS_RETENTION_HOURS * 60 * 60 * 1000);
        currentPosts = currentPosts.filter(post => new Date(post.created).getTime() > cutoffTime);
        
        if (currentPosts.length > MAX_POSTS_IN_CACHE) {
          currentPosts = currentPosts.slice(0, MAX_POSTS_IN_CACHE);
        }
        
        await redis.set(ACTIVE_CACHE_KEY, JSON.stringify(currentPosts));
        
        // Atualiza Data APÓS encontrar novos posts
        if (uniqueNewPosts.length > 0) {
            // Encontra o post mais recente entre os novos
            let latestPost = uniqueNewPosts[0];
            for (const post of uniqueNewPosts) {
                if (new Date(post.created) > new Date(latestPost.created)) latestPost = post;
            }
            const newLastPostDate = toISOUTC(latestPost.created);
            await redis.set(LAST_POST_DATE_KEY, newLastPostDate);
            console.log(`📅 Nova data do post mais recente: ${newLastPostDate}`);
        }
        console.log(`✅ Cache atualizado: ${uniqueNewPosts.length} novos posts`);
        
      } else {
        // CORREÇÃO 2: Se não encontrou novos posts, consulta o banco para 
        // avançar o ponteiro LAST_POST_DATE_KEY, evitando o congelamento.
        console.log('📭 Nenhum novo post encontrado, verificando a data mais recente do banco...');
        
        const latestDbDate = await getLatestPostDate(); // Busca o post mais novo do DB
        if (latestDbDate) {
             // Atualiza o ponteiro de busca, garantindo que não fique preso.
             await redis.set(LAST_POST_DATE_KEY, latestDbDate);
             console.log(`📅 Ponteiro de data avançado para o post mais novo do DB: ${latestDbDate}`);
        } else {
             console.log('⚠️ Banco de dados não retornou data recente.');
        }
      }
    }
    
    // ESTA CHAVE SEMPRE ATUALIZA PARA A HORA DA EXECUÇÃO
    await redis.set(LAST_UPDATE_KEY, new Date().toISOString());
    
  } catch (error) {
    console.error('❌ Erro na atualização do cache ativo:', error);
  }
}

/**
 * Inicia o sistema de cache ativo
 */
function startActiveCacheSystem() {
  // Executa imediatamente na inicialização (com delay para garantir conexões)
  setTimeout(() => {
    console.log('🚀 Iniciando sistema de cache ativo...');
    updateActiveCache();
  }, 3000);
  
  // Agenda atualizações periódicas
  const updateInterval = setInterval(updateActiveCache, CACHE_UPDATE_INTERVAL);
  
  console.log(`🕐 Sistema de cache ativo iniciado (atualiza a cada ${CACHE_UPDATE_INTERVAL / 60000} minutos)`);
  
  // Retorna a referência para poder limpar se necessário
  return updateInterval;
}

// ========== MIDDLEWARE DE CACHE PARA REQUISIÇÕES ==========

// Cache em memória de fallback
const memoryCache = new Map();
const MEMORY_CACHE_TTL = 60 * 1000; // 1 minuto

/**
 * Middleware de cache para requisições
 */
const cacheMiddleware = async (req, res, next) => {
  const { limit = '100', page = '1' } = req.query;
  const cacheKey = `req:posts:${limit}:${page}`;
  
  try {
    // Tenta buscar do Redis primeiro
    const cachedData = await redis.get(cacheKey);
    if (cachedData) {
      console.log('📦 Cache HIT no Redis (requisição)');
      return res.json({
        ...JSON.parse(cachedData),
        cached: true,
        source: 'redis_request_cache'
      });
    }
    
    // Intercepta a resposta para salvar no cache
    const originalJson = res.json.bind(res);
    res.json = function(data) {
      // Salva no Redis com TTL de 1 minuto
      redis.setex(cacheKey, 60, JSON.stringify(data))
        .then(() => console.log(`💾 Cache de requisição salvo: ${cacheKey}`))
        .catch(err => console.error('Erro ao salvar no Redis:', err.message));
      
      return originalJson({
        ...data,
        cached: false,
        source: 'active_cache'
      });
    };
    
    next();
  } catch (redisError) {
    console.warn('Redis não disponível para cache de requisição:', redisError.message);
    // Fallback para cache em memória
    const cached = memoryCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < MEMORY_CACHE_TTL) {
      console.log('📦 Cache HIT em memória (requisição)');
      return res.json({
        ...cached.data,
        cached: true,
        source: 'memory_request_cache'
      });
    }
    
    const originalJson = res.json.bind(res);
    res.json = function(data) {
      memoryCache.set(cacheKey, {
        timestamp: Date.now(),
        data: data
      });
      
      // Limpa cache antigo
      if (memoryCache.size > 100) {
        const firstKey = memoryCache.keys().next().value;
        memoryCache.delete(firstKey);
      }
      
      return originalJson({
        ...data,
        cached: false,
        source: 'active_cache'
      });
    };
    
    next();
  }
};

// ========== ENDPOINTS ==========

/**
 * Endpoint principal - usa cache ativo
 */
app.get("/api/posts", cacheMiddleware, async (req, res) => {
  try {
    const page = parseInt(req.query.page || "1", 10);
    const limit = parseInt(req.query.limit || "1000", 10);
    //const limit = parseInt(req.query.limit, 10) || allPosts.length;
    const offset = (page - 1) * limit;
    
    // Obtém os posts do cache ativo
    const cachedPostsJson = await redis.get(ACTIVE_CACHE_KEY);
    if (!cachedPostsJson) {
      // Se não houver cache ativo, busca do banco
      console.log('⚠️ Cache ativo vazio, buscando do banco...');
      const recentPosts = await getLatestPosts(24, limit);
      
      return res.json({
        total: recentPosts.length,
        items: recentPosts,
        page,
        limit,
        totalPages: 1,
        timestamp: new Date().toISOString(),
        cacheStatus: 'no_active_cache'
      });
    }
    
    const allPosts = JSON.parse(cachedPostsJson);
    const total = allPosts.length;
    const paginatedPosts = allPosts.slice(offset, offset + limit);
    
    // Obtém informações do cache
    const lastUpdate = await redis.get(LAST_UPDATE_KEY);
    const lastPostDate = await redis.get(LAST_POST_DATE_KEY);
    
    res.json({
      total,
      items: paginatedPosts,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      timestamp: new Date().toISOString(),
      cacheStatus: 'active_cache',
      cacheInfo: {
        postsCount: total,
        lastUpdate: lastUpdate || 'N/A',
        lastPostDate: lastPostDate || 'N/A'
      }
    });
  } catch (err) {
    console.error("❌ Erro ao buscar posts:", err);
    res.status(500).json({ 
      error: "Erro ao buscar posts", 
      message: err.message,
      timestamp: new Date().toISOString()
    });
  }
});

/**
 * Endpoint para buscar posts diretamente do banco (para debug)
 */
app.get("/api/posts/direct", async (req, res) => {
  try {
    const hours = parseInt(req.query.hours || "24", 10);
    const limit = parseInt(req.query.limit || "100", 10);
    
    console.log(`🔍 Buscando posts diretamente do banco (últimas ${hours}h)`);
    
    const recentPosts = await getLatestPosts(hours, limit);
    
    res.json({
      total: recentPosts.length,
      items: recentPosts,
      query: { hours, limit },
      timestamp: new Date().toISOString(),
      source: 'database_direct'
    });
  } catch (err) {
    console.error("❌ Erro no banco de dados:", err);
    res.status(500).json({ 
      error: "Erro no banco de dados", 
      message: err.message
    });
  }
});

/**
 * Endpoint para estatísticas do cache ativo
 */
app.get("/api/cache/active/stats", async (req, res) => {
  try {
    const cachedPostsJson = await redis.get(ACTIVE_CACHE_KEY);
    const lastUpdate = await redis.get(LAST_UPDATE_KEY);
    const lastPostDate = await redis.get(LAST_POST_DATE_KEY);
    const posts = cachedPostsJson ? JSON.parse(cachedPostsJson) : [];
    
    // Encontra o post mais antigo e mais recente
    let oldestPost = null;
    let newestPost = null;
    
    if (posts.length > 0) {
      posts.forEach(post => {
        if (!oldestPost || new Date(post.created) < new Date(oldestPost.created)) {
          oldestPost = post;
        }
        if (!newestPost || new Date(post.created) > new Date(newestPost.created)) {
          newestPost = post;
        }
      });
    }
    
    // Verifica o formato das datas armazenadas
    const lastPostDateFormatted = toISOUTC(lastPostDate);
    
    res.json({
      activeCache: {
        totalPosts: posts.length,
        lastUpdate: lastUpdate || 'N/A',
        lastPostDate: lastPostDateFormatted || lastPostDate || 'N/A',
        lastPostDateValid: !!lastPostDateFormatted,
        oldestPost: oldestPost ? { 
          id: oldestPost.id, 
          created: oldestPost.created,
          author: oldestPost.author,
          title: oldestPost.title?.substring(0, 50) + '...'
        } : null,
        newestPost: newestPost ? { 
          id: newestPost.id, 
          created: newestPost.created,
          author: newestPost.author,
          title: newestPost.title?.substring(0, 50) + '...'
        } : null,
        memoryUsage: `${Math.round(JSON.stringify(posts).length / 1024)}KB`
      },
      redis: {
        connected: redis.status === 'ready',
        status: redis.status
      },
      system: {
        uptime: process.uptime(),
        memory: {
          rss: `${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB`,
          heap: `${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`
        }
      }
    });
  } catch (error) {
    res.status(500).json({ error: "Falha ao buscar estatísticas", detail: error.message });
  }
});

/**
 * Forçar atualização do cache ativo
 */
app.post("/api/cache/active/update", async (req, res) => {
  try {
    await updateActiveCache();
    res.json({
      success: true,
      message: "Cache ativo atualizado manualmente",
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ 
      success: false,
      error: "Falha ao atualizar cache",
      detail: error.message 
    });
  }
});

/**
 * Limpar cache ativo e redefinir datas
 */

app.delete("/api/cache/active/clear", async (req, res) => {
  try {
    // 1. Define as chaves que devem ser limpas.
    const keys = [ACTIVE_CACHE_KEY, LAST_UPDATE_KEY, LAST_POST_DATE_KEY].filter(Boolean);

    // 2. CORREÇÃO ESSENCIAL: Uso do Spread Operator (...)
    // Isso transforma o array keys em uma lista de argumentos: redis.del('key1', 'key2', 'key3')
    if (keys.length > 0) {
      await redis.del(...keys); // <--- ESTA É A CORREÇÃO
      console.log(`✅ Chaves do Redis apagadas: ${keys.join(', ')}`);
    } else {
      console.log('⚠️ Nenhuma chave de cache ativa para deletar.');
    }

    // 3. Aciona a recarga imediatamente
    // Isso garante que o cache seja reconstruído imediatamente após a limpeza.
    setTimeout(() => {
        console.log('🔄 Disparando recarga de cache ativo após limpeza...');
        updateActiveCache();
    }, 100);

    res.json({
      success: true,
      message: "Cache ativo limpo e recarga de 24h disparada.",
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error("❌ Falha crítica ao limpar cache:", error);
    res.status(500).json({
      success: false,
      error: "Falha ao limpar cache",
      detail: error.message
    });
  }
});


/**
 * Endpoint para verificar e corrigir a data no Redis
 */
app.post("/api/cache/active/fix-date", async (req, res) => {
  try {
    const currentDate = await redis.get(LAST_POST_DATE_KEY);
    const correctedDate = toISOUTC(currentDate);
    
    if (correctedDate && correctedDate !== currentDate) {
      await redis.set(LAST_POST_DATE_KEY, correctedDate);
      
      res.json({
        success: true,
        message: "Data corrigida com sucesso",
        original: currentDate,
        corrected: correctedDate,
        timestamp: new Date().toISOString()
      });
    } else {
      res.json({
        success: true,
        message: "Data já está no formato correto",
        date: currentDate,
        timestamp: new Date().toISOString()
      });
    }
  } catch (error) {
    res.status(500).json({ 
      success: false,
      error: "Falha ao corrigir data",
      detail: error.message 
    });
  }
});

/**
 * Endpoint de saúde
 */
app.get("/health", async (req, res) => {
  try {
    await pool.query('SELECT 1');
    await redis.ping();
    
    const cachedPostsJson = await redis.get(ACTIVE_CACHE_KEY);
    const posts = cachedPostsJson ? JSON.parse(cachedPostsJson) : [];
    const lastPostDate = await redis.get(LAST_POST_DATE_KEY);
    const lastPostDateFormatted = toISOUTC(lastPostDate);
    
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      services: {
        postgresql: 'healthy',
        redis: 'healthy'
      },
      activeCache: {
        enabled: true,
        postsCount: posts.length,
        lastUpdate: await redis.get(LAST_UPDATE_KEY) || 'N/A',
        lastPostDate: lastPostDateFormatted || 'N/A',
        dateValid: !!lastPostDateFormatted
      },
      uptime: process.uptime()
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      error: error.message
    });
  }
});

/**
 * Rota inicial
 */
app.get("/", (req, res) => {
  res.json({
    message: "API de Cache Ativo Hive",
    endpoints: {
      posts: "GET /api/posts",
      posts_direct: "GET /api/posts/direct",
      cache_stats: "GET /api/cache/active/stats",
      update_cache: "POST /api/cache/active/update",
      clear_cache: "DELETE /api/cache/active/clear",
      fix_date: "POST /api/cache/active/fix-date",
      health: "GET /health"
    },
    timestamp: new Date().toISOString()
  });
});

const PORT = Number(process.env.PORT || 4000);

// Inicia o servidor
app.listen(PORT, '0.0.0.0', () => {
  console.log(`
🚀 Servidor rodando na porta ${PORT}
📊 Ambiente: ${process.env.NODE_ENV || 'development'}
💾 PostgreSQL: ${process.env.PGHOST}:${process.env.PGPORT}/${process.env.PGDATABASE}
🔴 Redis: ${redisConfig.host}:${redisConfig.port}
🔄 Cache Ativo: Atualização automática a cada ${CACHE_UPDATE_INTERVAL / 60000}min
📝 Endpoints:
   GET  /                         - Documentação
   GET  /api/posts                - Posts do cache ativo
   GET  /api/posts/direct         - Posts direto do banco
   GET  /api/cache/active/stats   - Estatísticas do cache
   POST /api/cache/active/update  - Forçar atualização
   DELETE /api/cache/active/clear - Limpar cache
   POST /api/cache/active/fix-date - Corrigir data no Redis
   GET  /health                   - Saúde do servidor
  `);
  
  // Inicia o sistema de cache ativo
  startActiveCacheSystem();
});

// Limpeza ao encerrar o processo
process.on('SIGTERM', async () => {
  console.log('🛑 Recebido SIGTERM, encerrando...');
  await pool.end();
  await redis.quit();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('🛑 Recebido SIGINT, encerrando...');
  await pool.end();
  await redis.quit();
  process.exit(0);
});