import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import org.junit.Test;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.utility.DockerImageName;

import static org.junit.Assert.assertEquals;

public class RedisTest {
    @Test
    public void guestDockerReturnsPong() throws Exception {
        var image = DockerImageName.parse(System.getenv("SPIKE_REDIS_RUN_IMAGE"));
        try (var redis = new GenericContainer<>(image)
                .withImagePullPolicy(ignored -> false).withExposedPorts(6379)) {
            redis.start();
            try (var socket = new Socket()) {
                socket.connect(new InetSocketAddress(redis.getHost(), redis.getMappedPort(6379)), 5000);
                socket.setSoTimeout(5000);
                socket.getOutputStream().write("*1\r\n$4\r\nPING\r\n".getBytes(StandardCharsets.US_ASCII));
                var reader = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                assertEquals("+PONG", reader.readLine());
            }
        }
    }
}
