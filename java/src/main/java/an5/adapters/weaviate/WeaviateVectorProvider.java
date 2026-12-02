package an5.adapters.weaviate;

import an5.adapters.vector.VectorStoreProvider;
import an5.adapters.vector.WireProvider;

import java.io.IOException;
import java.util.List;

/** Weaviate wire contract: batch objects plus the ready probe and GraphQL search. */
public final class WeaviateVectorProvider implements WireProvider {

    @Override
    public boolean health(VectorStoreProvider client) throws IOException, InterruptedException {
        client.call("GET", "/v1/.well-known/ready", null);
        return true;
    }

    @Override
    public int upsert(VectorStoreProvider client, List<VectorStoreProvider.VectorRecord> vectors)
            throws IOException, InterruptedException {
        StringBuilder sb = new StringBuilder("{\"objects\":[");
        for (int i = 0; i < vectors.size(); i++) {
            if (i > 0) sb.append(',');
            VectorStoreProvider.VectorRecord r = vectors.get(i);
            sb.append("{\"class\":").append(VectorStoreProvider.quote(client.collection()))
              .append(",\"id\":").append(VectorStoreProvider.quote(r.id))
              .append(",\"vector\":").append(VectorStoreProvider.vecJson(r.vector)).append('}');
        }
        sb.append("]}");
        client.call("POST", "/v1/batch/objects", sb.toString());
        return vectors.size();
    }

    @Override
    public String search(VectorStoreProvider client, List<Double> vector, int k, String metric)
            throws IOException, InterruptedException {
        String query = "{ Get { " + client.collection() + "(nearVector: { vector: "
                + VectorStoreProvider.vecJson(vector) + " }, limit: " + k
                + ") { _additional { id distance } } } }";
        return client.call("POST", "/v1/graphql",
                "{\"query\":" + VectorStoreProvider.quote(query) + "}");
    }
}
