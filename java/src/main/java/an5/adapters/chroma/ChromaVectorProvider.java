package an5.adapters.chroma;

import an5.adapters.vector.VectorStoreProvider;
import an5.adapters.vector.WireProvider;

import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Chroma wire contract: v2 tenant/database collections with a resolved collection id. */
public final class ChromaVectorProvider implements WireProvider {

    private static final Pattern ID = Pattern.compile("\"id\"\\s*:\\s*\"([^\"]+)\"");

    private final Map<String, String> chromaIds = new HashMap<>();

    @Override
    public boolean health(VectorStoreProvider client) throws IOException, InterruptedException {
        client.call("GET", "/api/v2/heartbeat", null);
        return true;
    }

    @Override
    public int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException {
        String cid = resolveChromaId(client, client.collection());
        StringBuilder ids = new StringBuilder("[");
        StringBuilder embs = new StringBuilder("[");
        for (int i = 0; i < vectors.size(); i++) {
            if (i > 0) { ids.append(','); embs.append(','); }
            ids.append(VectorStoreProvider.quote(vectors.get(i).id));
            embs.append(VectorStoreProvider.vecJson(vectors.get(i).vector));
        }
        ids.append(']');
        embs.append(']');
        client.call("POST", chromaBase(client) + "/" + VectorStoreProvider.enc(cid) + "/upsert",
                "{\"ids\":" + ids + ",\"embeddings\":" + embs + "}");
        return vectors.size();
    }

    @Override
    public String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        return client.call("POST",
                chromaBase(client) + "/" + VectorStoreProvider.enc(resolveChromaId(client, client.collection())) + "/query",
                "{\"query_embeddings\":[" + VectorStoreProvider.vecJson(vector) + "],\"n_results\":" + k + "}");
    }

    private String chromaBase(VectorStoreProvider client) {
        return "/api/v2/tenants/" + VectorStoreProvider.enc(client.tenant())
                + "/databases/" + VectorStoreProvider.enc(client.database()) + "/collections";
    }

    private String resolveChromaId(VectorStoreProvider client, String name) throws IOException, InterruptedException {
        if (chromaIds.containsKey(name)) return chromaIds.get(name);
        try {
            String res = client.call("GET", chromaBase(client) + "/" + VectorStoreProvider.enc(name), null);
            Matcher m = ID.matcher(res);
            if (m.find()) {
                chromaIds.put(name, m.group(1));
                return m.group(1);
            }
        } catch (IOException ignored) {}
        String created = client.call("POST", chromaBase(client),
                "{\"name\":" + VectorStoreProvider.quote(name) + ",\"get_or_create\":true}");
        Matcher m = ID.matcher(created);
        String cid = m.find() ? m.group(1) : name;
        chromaIds.put(name, cid);
        return cid;
    }
}
